import { confirmEffect } from '../../../src/lib/quote-request/intake-callback.ts';
import type { IntakeEnv } from '../../../src/lib/quote-request/intake.ts';

export const onRequest = ({ request, env }: { request: Request; env: IntakeEnv }) => confirmEffect(request, env);
