import { assertValidExtensionId } from '../../../packages/protocols/client/extensions-contract';
import { listExtensions } from './store';

export interface ComponentGapInput {
  /** Persisted client message identity, provided by the host, never by rendered content. */
  messageId: string;
  blockIndex: number;
  componentId: string;
  props: unknown;
  catalogState: 'match' | 'no-match' | 'unverified';
  dismissed?: boolean;
}

export interface PrivateComponentSuggestion {
  kind: 'private-component-suggestion';
  origin: { messageId: string; blockIndex: number };
  componentId: string;
  action: 'prepare-private-component';
  consentRequired: true;
  syntheticPreview: {
    kind: 'synthetic';
    fields: ReadonlyArray<{ title: string; example: string }>;
  };
}

/** This is a presentation suggestion, never an installer or an authorization decision. */
export function suggestPrivateComponent(
  input: ComponentGapInput,
  controllerHome?: string,
): PrivateComponentSuggestion | undefined {
  if (input.catalogState !== 'no-match' || input.dismissed) return undefined;
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(input.messageId) ||
    !Number.isSafeInteger(input.blockIndex) ||
    input.blockIndex < 0
  )
    return undefined;
  try {
    assertValidExtensionId(input.componentId);
  } catch {
    return undefined;
  }

  const props = input.props;
  if (!props || typeof props !== 'object' || Array.isArray(props)) return undefined;
  const proto = Object.getPrototypeOf(props);
  if ((proto !== Object.prototype && proto !== null) || Object.keys(props).length === 0) return undefined;

  // An installed-but-disabled or restart-staged component must not be re-created.
  if (listExtensions(controllerHome).some((entry) => entry.kind === 'component' && entry.id === input.componentId))
    return undefined;

  // The preview deliberately never copies values, field names, code, URLs, or actions
  // from the result. The existing readable fallback remains visible in the host.
  return {
    kind: 'private-component-suggestion',
    origin: { messageId: input.messageId, blockIndex: input.blockIndex },
    componentId: input.componentId,
    action: 'prepare-private-component',
    consentRequired: true,
    syntheticPreview: {
      kind: 'synthetic',
      fields: [
        { title: 'Example field', example: 'Example value' },
        { title: 'Example count', example: '3' },
      ],
    },
  };
}
