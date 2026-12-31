import { captureBindings, receiveConversion, type ConversionHandoffEnv } from '../../src/lib/outcome-measurement/conversion-handoff.ts';

export const onRequest = (context: { request: Request; env: ConversionHandoffEnv; data?: Record<string, unknown> }) =>
  receiveConversion(context.request, captureBindings(context));
