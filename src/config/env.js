import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DATABASE_URL: z.string().min(1).default('postgres://tomato:tomato@localhost:5432/tomato'),
  DB_SSL: z
    .string()
    .default('false')
    .transform((v) => v === 'true' || v === '1'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),

  JWT_SECRET: z.string().min(8).default('tomato_dev_jwt_secret_change_in_prod'),
  JWT_EXPIRES_IN: z.string().default('7d'),

  WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),

  ENABLE_EVAL_HOOKS: z
    .string()
    .default('false')
    .transform((v) => v === 'true' || v === '1'),

  OFFER_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(30),
  RIDER_OFFLINE_SECONDS: z.coerce.number().int().positive().default(60),

  RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().positive().default(60),
  RATE_LIMIT_WRITE_MAX: z.coerce.number().int().positive().default(1000),
  RATE_LIMIT_PING_MAX: z.coerce.number().int().positive().default(60),
  RATE_LIMIT_SUPPORT_MAX: z.coerce.number().int().positive().default(30),
  RATE_LIMIT_AUTH_MAX: z.coerce.number().int().positive().default(60),

  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_MODEL: z.string().default('gemini-3.5-flash-lite'),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
