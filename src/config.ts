import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk';
import { z } from 'zod';

const url = z.url().transform((v) => v.replace(/\/+$/, ''));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3001),
  DATABASE_URL: z.string().min(1),
  /** Public origin of the web app. Payment links point here, and only it may send cookies. */
  APP_URL: url,
  STELLAR_NETWORK: z.enum(['testnet', 'public']).default('testnet'),
  HORIZON_URL: url,
  SOROBAN_RPC_URL: url,
  USDC_ISSUER: z.string().refine((v) => StrKey.isValidEd25519PublicKey(v), 'must be a G… address'),
  COMPLIANCE_CONTRACT_ID: z.string().refine((v) => StrKey.isValidContract(v), 'must be a C… address'),
  /** What to do with a payer the compliance contract has no entry for. Blocked is always refused. */
  COMPLIANCE_UNKNOWN_POLICY: z.enum(['allow', 'deny']).default('allow'),
  /** Holds clients' payments until a job is settled. Its deployment fixes the token and the cap. */
  LOCK_CONTRACT_ID: z.string().refine((v) => StrKey.isValidContract(v), 'must be a C… address'),
  /** Decides disputes on new jobs. Shown to both sides before anything is locked. */
  LOCK_REFEREE: z.string().refine((v) => StrKey.isValidEd25519PublicKey(v), 'must be a G… address'),
  /** The contract's own cap, so people hear about it before a wallet opens. */
  LOCK_MAX_USDC: z.string().regex(/^\d{1,11}(\.\d{1,7})?$/).default('1000'),
  /**
   * Pays the network fee for steps anyone may trigger: paying out after a silent review, or
   * after a silent referee. It can't decide where money goes. Without it, people click instead.
   */
  KEEPER_SECRET: z.string().refine((v) => StrKey.isValidEd25519SecretSeed(v), 'must be an S… secret').optional(),
  /** 32 bytes, hex. Encrypts webhook secrets at rest. */
  ENCRYPTION_KEY: z.string().regex(/^[0-9a-f]{64}$/i, 'must be 64 hex characters'),
  /** Proxies in front of the API whose X-Forwarded-For entries can be believed. */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),
  /** Development only: lets webhooks reach http:// and private addresses. */
  ALLOW_PRIVATE_WEBHOOKS: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
});

export type Config = z.infer<typeof schema> & { networkPassphrase: string };
export const CONFIG = Symbol('CONFIG');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${lines.join('\n')}`);
  }
  if (parsed.data.NODE_ENV === 'production' && parsed.data.ALLOW_PRIVATE_WEBHOOKS) {
    throw new Error('ALLOW_PRIVATE_WEBHOOKS cannot be enabled in production');
  }
  const { KEEPER_SECRET: keeper, LOCK_REFEREE: referee } = parsed.data;
  if (keeper && Keypair.fromSecret(keeper).publicKey() === referee) {
    throw new Error('KEEPER_SECRET must not be the referee’s key: this service would then decide disputes');
  }
  return {
    ...parsed.data,
    networkPassphrase: parsed.data.STELLAR_NETWORK === 'public' ? Networks.PUBLIC : Networks.TESTNET,
  };
}
