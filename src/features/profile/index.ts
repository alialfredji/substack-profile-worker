import { database } from '../../database.js';
import { createProfileQueue } from './queue.js';
import { profileSchema } from './db.js';
import { startProfileWorker } from './worker.js';

export async function startProfileFeature() {
  await database.query(profileSchema);
  await createProfileQueue();
  await startProfileWorker();
}
