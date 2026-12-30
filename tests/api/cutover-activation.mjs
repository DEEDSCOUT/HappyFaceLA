// Repeat the identical delayed-writer and keyless-reader assertions with the
// storage prerequisite present. The unguarded RED entry points stay intact.
import { staleWriterContract } from './cutover-old-writer.mjs';
import { delayedReaderContract } from './cutover-keyless-reader.mjs';
import { activate } from './cutover-rehearsal.mjs';

staleWriterContract(activate);
delayedReaderContract(activate);
