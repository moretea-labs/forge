/**
 * Compatibility export for CLI callers.
 * The protocol-neutral hook route contract lives below CLI so Runtime and Client
 * discovery can observe the same lifecycle registry without importing CLI code.
 */
export * from '../../runtime/shared/hook-route-contract';
