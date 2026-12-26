import { GoogleGenAI, Type } from '@google/genai';
import { env } from '../../config/env.js';
import { query } from '../../config/db.js';
import { logger } from '../../config/logger.js';
import { getOrderById } from '../orders/orders.service.js';
import {
  classifyDelayReason,
  getDispatchStatus,
  getOrderDetails,
  getOrderTimeline,
  getRiderLocationAndEta,
} from './support.tools.js';

const SYSTEM_INSTRUCTION = `You are Tomato's order support assistant.
STRICT GROUNDING RULES:
1. You MUST call the provided read-only tools to inspect real database and Redis state before answering.
2. NEVER invent, guess, or extrapolate an order status, payment status, rider location, or ETA.
3. Always state the exact current order status returned by getOrderDetails.
4. If the user asks why the order is late, cite only real evidence returned by the tools (e.g. payment status, elapsed preparation time, expired rider offers, rider offline status, or current ETA).
5. Keep your response concise, accurate, and helpful (2-4 sentences).`;

const TOOL_DECLARATIONS = [
  {
    name: 'getOrderDetails',
    description: 'Fetch authoritative order status, payment status, total, timestamps, and restaurant info from PostgreSQL.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        order_id: { type: Type.STRING, description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'getOrderTimeline',
    description: 'Fetch the chronological audit log of order status transitions from PostgreSQL.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        order_id: { type: Type.STRING, description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'getDispatchStatus',
    description: 'Fetch rider dispatch offer counts (total, pending, accepted, expired) for the order.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        order_id: { type: Type.STRING, description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'getRiderLocationAndEta',
    description: 'Fetch live rider online status, coordinates from Redis, and computed ETA in minutes.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        order_id: { type: Type.STRING, description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
];

async function executeTool(name, orderId) {
  if (name === 'getOrderDetails') return getOrderDetails(orderId);
  if (name === 'getOrderTimeline') return getOrderTimeline(orderId);
  if (name === 'getDispatchStatus') return getDispatchStatus(orderId);
  if (name === 'getRiderLocationAndEta') return getRiderLocationAndEta(orderId);
  return { error: `Unknown tool: ${name}` };
}

function buildDeterministicGroundedAnswer({ details, dispatch, riderInfo, delayReason }) {
  const status = details.status;
  const etaPart =
    riderInfo.eta_minutes !== null && status !== 'DELIVERED' && status !== 'CANCELLED'
      ? ` Estimated delivery time is about ${riderInfo.eta_minutes} minute(s).`
      : '';

  if (status === 'DELIVERED') {
    return `Your order is currently DELIVERED (delivered at ${details.delivered_at}).`;
  }
  if (status === 'CANCELLED') {
    return `Your order is currently CANCELLED (cancelled at ${details.cancelled_at}).`;
  }
  if (status === 'PLACED') {
    if (details.payment_status !== 'SUCCEEDED') {
      return `Your order is currently PLACED and waiting for payment confirmation (payment status: ${details.payment_status}). The restaurant can only accept it once payment succeeds.`;
    }
    return `Your order is currently PLACED with payment confirmed (${details.payment_status}) and is waiting for ${details.restaurant_name} to accept it.${etaPart}`;
  }
  if (status === 'ACCEPTED') {
    const delayNote =
      delayReason === 'RESTAURANT_PREP_DELAY'
        ? ' Preparation at the restaurant is taking longer than usual.'
        : '';
    return `Your order is currently ACCEPTED and being prepared by ${details.restaurant_name}.${delayNote}${etaPart}`;
  }
  if (status === 'READY') {
    if (!details.assigned_rider_id) {
      if (dispatch.expired_offers > 0) {
        return `Your order is READY at ${details.restaurant_name}. We are assigning a rider—${dispatch.expired_offers} earlier rider offer(s) timed out and dispatch is offering to the next nearest available rider.${etaPart}`;
      }
      return `Your order is READY at ${details.restaurant_name} and our dispatch system is finding the nearest available rider (${dispatch.pending_offers} pending offer(s)).${etaPart}`;
    }
    if (!riderInfo.rider_online) {
      return `Your order is READY and assigned to a rider, but the rider has not sent a location update in over 60 seconds (currently offline).${etaPart}`;
    }
    return `Your order is READY and a rider has been assigned and is heading to ${details.restaurant_name} for pickup.${etaPart}`;
  }
  if (status === 'PICKED_UP') {
    if (!riderInfo.rider_online) {
      return `Your order is PICKED_UP and on its way, though the rider's live GPS signal is currently offline.${etaPart}`;
    }
    return `Your order is PICKED_UP and your rider is currently on the way to you (last GPS update ${riderInfo.last_ping_seconds_ago ?? 0}s ago).${etaPart}`;
  }

  return `Your order status is ${status}.${etaPart}`;
}

async function generateLlmGroundedAnswer({ orderId, question }) {
  const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
  const toolsUsed = [];
  const contents = [
    {
      role: 'user',
      parts: [{ text: `Order ID: ${orderId}\nCustomer question: ${question}` }],
    },
  ];

  for (let turn = 0; turn < 5; turn++) {
    const response = await ai.models.generateContent({
      model: env.GEMINI_MODEL,
      contents,
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        temperature: 0.1,
        tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
      },
    });

    const functionCalls = response.functionCalls;
    if (!functionCalls || functionCalls.length === 0) {
      const text = response.text?.trim();
      if (text) {
        return { answer: text, toolsUsed };
      }
      break;
    }

    // Append model's tool call turn (preserve raw candidate content including thoughtSignature for Gemini 3+)
    if (response.candidates?.[0]?.content) {
      contents.push(response.candidates[0].content);
    } else {
      contents.push({
        role: 'model',
        parts: functionCalls.map((fc) => ({ functionCall: fc })),
      });
    }

    // Execute tools against real DB/Redis (always pinned to the authorized orderId)
    const responseParts = [];
    for (const fc of functionCalls) {
      toolsUsed.push(fc.name);
      const toolResult = await executeTool(fc.name, orderId);
      responseParts.push({
        functionResponse: {
          ...(fc.id ? { id: fc.id } : {}),
          name: fc.name,
          response: { result: toolResult },
        },
      });
    }

    contents.push({ role: 'user', parts: responseParts });
  }

  return null;
}

const LLM_TIMEOUT_MS = 8_000;
const LLM_COOLDOWN_MS = 60_000;
let llmCooldownUntil = 0;

function isRateLimitOrUnavailable(err) {
  const status = Number(err?.status ?? err?.code);
  const msg = String(err?.message || '');
  return (
    status === 429 ||
    status === 503 ||
    msg.includes('429') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('503') ||
    msg.includes('UNAVAILABLE')
  );
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`LLM support call timed out after ${ms}ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function askSupport({ orderId, question, user }) {
  // Enforce RBAC & order existence first
  await getOrderById({ orderId, user });

  // Gather authoritative evidence from read-only tools
  const [details, timeline, dispatch, riderInfo] = await Promise.all([
    getOrderDetails(orderId),
    getOrderTimeline(orderId),
    getDispatchStatus(orderId),
    getRiderLocationAndEta(orderId),
  ]);

  const delayReason = classifyDelayReason({ details, dispatch, riderInfo });

  // Record delay classification for ops visibility
  await query(
    `INSERT INTO support_delay_logs (order_id, question, delay_reason, order_status)
     VALUES ($1, $2, $3, $4)`,
    [orderId, question, delayReason, details.status]
  );

  let answer = null;
  let toolsUsed = [
    'getOrderDetails',
    'getOrderTimeline',
    'getDispatchStatus',
    'getRiderLocationAndEta',
  ];

  if (env.GEMINI_API_KEY && Date.now() >= llmCooldownUntil) {
    try {
      const llmResult = await withTimeout(
        generateLlmGroundedAnswer({ orderId, question }),
        LLM_TIMEOUT_MS
      );
      if (llmResult?.answer) {
        answer = llmResult.answer;
        if (llmResult.toolsUsed.length > 0) {
          toolsUsed = llmResult.toolsUsed;
        }
      }
    } catch (err) {
      if (isRateLimitOrUnavailable(err)) {
        llmCooldownUntil = Date.now() + LLM_COOLDOWN_MS;
        logger.warn(
          { err, orderId, cooldownMs: LLM_COOLDOWN_MS },
          'Gemini rate-limited/unavailable; cooling down and falling back to deterministic grounded answer'
        );
      } else {
        logger.warn({ err, orderId }, 'LLM support call failed; falling back to deterministic grounded answer');
      }
    }
  }

  if (!answer) {
    answer = buildDeterministicGroundedAnswer({ details, dispatch, riderInfo, delayReason });
  }

  return {
    order_id: orderId,
    answer,
    order_status: details.status,
    payment_status: details.payment_status,
    delay_reason: delayReason,
    eta_minutes: riderInfo.eta_minutes,
    tools_used: toolsUsed,
    evidence: {
      assigned_rider_id: details.assigned_rider_id,
      rider_online: riderInfo.rider_online,
      rider_location: riderInfo.rider_location,
      dispatch,
      timeline_events: timeline.length,
    },
  };
}
