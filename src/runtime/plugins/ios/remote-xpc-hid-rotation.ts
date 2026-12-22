import { AssistantPluginError } from '../errors';

export type RemoteXpcHidRotation = 'none' | 'cw90' | 'ccw90' | '180';

export const REMOTE_XPC_HID_ROTATIONS: readonly RemoteXpcHidRotation[] = ['none', 'cw90', 'ccw90', '180'] as const;

export const PYTHON_NORMALIZED_POINT_SOURCE = String.raw`def normalized_point(x, y, width, height, rotation='none'):
    if width <= 1 or height <= 1:
        raise ValueError('display dimensions must be > 1')
    u = max(0.0, min(1.0, x / (width - 1)))
    v = max(0.0, min(1.0, y / (height - 1)))
    if rotation == 'cw90':
        nu, nv = 1.0 - v, u
    elif rotation == 'ccw90':
        nu, nv = v, 1.0 - u
    elif rotation == '180':
        nu, nv = 1.0 - u, 1.0 - v
    elif rotation in ('none', '', None):
        nu, nv = u, v
    else:
        raise ValueError(f'unsupported rotation: {rotation}')
    nx = max(0, min(65535, int(nu * 65535)))
    ny = max(0, min(65535, int(nv * 65535)))
    return nx, ny`;

export function normalizeRemoteXpcHidPoint(
  x: number,
  y: number,
  width: number,
  height: number,
  rotation: RemoteXpcHidRotation = 'none',
): [number, number] {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 1 || height <= 1) {
    throw new Error('display dimensions must be > 1');
  }
  const u = Math.max(0, Math.min(1, x / (width - 1)));
  const v = Math.max(0, Math.min(1, y / (height - 1)));
  let nu = u;
  let nv = v;
  if (rotation === 'cw90') {
    nu = 1 - v;
    nv = u;
  } else if (rotation === 'ccw90') {
    nu = v;
    nv = 1 - u;
  } else if (rotation === '180') {
    nu = 1 - u;
    nv = 1 - v;
  } else if (rotation !== 'none') {
    throw new Error(`unsupported rotation: ${String(rotation)}`);
  }
  const nx = Math.max(0, Math.min(65535, Math.trunc(nu * 65535)));
  const ny = Math.max(0, Math.min(65535, Math.trunc(nv * 65535)));
  return [nx, ny];
}

export function validateRemoteXpcHidRotation(rotation: RemoteXpcHidRotation | undefined): void {
  if (rotation !== undefined && !REMOTE_XPC_HID_ROTATIONS.includes(rotation)) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      `Unsupported RemoteXPC HID rotation: ${String(rotation)}. Expected one of ${REMOTE_XPC_HID_ROTATIONS.join(', ')}.`,
      { retryable: false },
    );
  }
}

export function validateRemoteXpcHidTouchGeometry(input: {
  action: 'tap' | 'swipe' | 'type';
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  x2?: number;
  y2?: number;
  rotation?: RemoteXpcHidRotation;
}): void {
  const requiresDisplay = input.action === 'tap' || input.action === 'swipe';
  if (
    requiresDisplay &&
    (!Number.isFinite(input.width) || !Number.isFinite(input.height) || input.width! <= 1 || input.height! <= 1)
  ) {
    throw new AssistantPluginError(
      'IOS_HID_DISPLAY_INVALID',
      'RemoteXPC touch input requires current positive display pixel dimensions.',
      { retryable: true },
    );
  }
  const points =
    input.action === 'tap'
      ? ([[input.x, input.y, 'tap']] as const)
      : input.action === 'swipe'
        ? ([
            [input.x, input.y, 'from'],
            [input.x2, input.y2, 'to'],
          ] as const)
        : [];
  for (const [x, y, label] of points) {
    if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        `${label} coordinates must be finite display pixels.`,
        { retryable: false },
      );
    }
    if (x < 0 || y < 0 || x > input.width! - 1 || y > input.height! - 1) {
      throw new AssistantPluginError(
        'IOS_HID_COORDINATE_OUT_OF_BOUNDS',
        `${label} coordinates are outside the current CoreDevice display.`,
        {
          retryable: false,
          details: { x, y, width: input.width, height: input.height },
        },
      );
    }
  }
  validateRemoteXpcHidRotation(input.rotation);
}
