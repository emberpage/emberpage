import {Schema} from 'effect';

/** Provider base URLs only; DNS resolution and provider requests are separate work. */
export const PinningEndpoint = Schema.String.check(Schema.isMaxLength(2048), Schema.makeFilter(value => {
  try {
    const url = new URL(value);
    const host = url.hostname;
    return value === value.trim() && !/[\s\\]/.test(value) && url.protocol === 'https:' &&
      !url.username && !url.password && !url.search && !url.hash &&
      host.length <= 253 && host.includes('.') && !/^[\d.]+$/.test(host) &&
      host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
      !/\.(?:localhost|local|internal|test|invalid|example)$/.test(host);
  } catch {return false;}
}));
export const PinningToken = Schema.String.check(Schema.isMaxLength(4096), Schema.isPattern(/^[a-zA-Z0-9._~+/-]+=*$/));
export const PinningConfiguration = Schema.Struct({endpoint: PinningEndpoint, token: PinningToken});
export interface PinningStatus {endpoint: string | null; configured: boolean}

export const RemotePinState = Schema.Literals(['unknown', 'queued', 'pinning', 'pinned', 'failed', 'canceled']);
export interface RemotePinStatus {state: typeof RemotePinState.Type | 'none'; endpoint: string | null}
