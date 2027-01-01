export interface PolarPluginOptions {
  db?: unknown;
  accessToken?: string;
  webhookSecret?: string;
  sandbox?: boolean;
  enabled?: boolean;
  userModel?: string;
  userTable?: string;
  plans?: Record<string, string>;
  tierMapping?: Record<string, string[]>;
  routes?: Record<string, string>;
  urls?: Record<string, string>;
  fields?: Record<string, string>;
  hooks?: Record<string, (...args: any[]) => any>;
  requireAuth?: (...args: any[]) => any;
  syncMiddleware?: boolean;
  syncBeforeCheckout?: boolean;
  [key: string]: unknown;
}

export interface PolarPluginInstance {
  name: string;
  version: string;
  description: string;
  csp: Record<string, string[]>;
  api: Record<string, any>;
  register(ctx: any): void;
  onRoutesReady(ctx: any): void;
}

export function polarPlugin(options?: PolarPluginOptions): PolarPluginInstance;
export default polarPlugin;

export function verifyPolarWebhook(rawBody: Buffer | string, headers: Record<string, string | string[] | undefined>, secret: string): boolean;
export function handlePolarWebhookEvent(event: Record<string, unknown>, knex: unknown, config: Record<string, unknown>, hooks?: Record<string, unknown>): Promise<unknown>;
export function createWebhookRawBodyMiddleware(): (req: any, res: any, next: () => void) => void;
export function polarCspDirectives(): Record<string, string[]>;
export function mergePolarCspDirectives(baseDirectives?: Record<string, string[]>): Record<string, string[]>;
export function isValidCheckoutRedirectUrl(url: string, sandbox?: boolean): boolean;
export function isValidPortalRedirectUrl(url: string, sandbox?: boolean): boolean;
export function generatePolarMigration(options?: Record<string, unknown>): string;
export function resolvePolarConfig(options?: PolarPluginOptions): Record<string, unknown>;
export declare const polarEnvSchema: unknown;
export function parsePolarEnv(env?: Record<string, string | undefined>): Record<string, unknown>;
export function syncBillingForAppUser(user: Record<string, unknown>, knex: unknown, config: Record<string, unknown>, opts?: Record<string, unknown>): Promise<unknown>;
