import { parentPort, workerData } from 'node:worker_threads';
import { hashEntries } from './files.mjs';

if (parentPort) parentPort.postMessage(hashEntries(workerData.root, workerData.names));
