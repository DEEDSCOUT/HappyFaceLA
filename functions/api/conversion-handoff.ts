import { receiveConversion, type ConversionHandoffEnv } from '../../src/lib/outcome-measurement/conversion-handoff.ts';

export const onRequest = ({ request, env }: { request: Request; env: ConversionHandoffEnv }) =>
  receiveConversion(request, env);
