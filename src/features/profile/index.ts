import { database } from '../../database.js';
import { createProfileQueue } from './queue.js';
import { profileSchema } from './db.js';
import { startProfileWorker } from './worker.js';
import { initializeDiscovery, startDiscoveryWorker } from '../discovery/index.js';

export async function initializeFeatures() {
  await database.query(profileSchema);
  await createProfileQueue();
  await initializeDiscovery();
}

export async function startProfileFeature() {
  await initializeFeatures();
  await startProfileWorker();
  await startDiscoveryWorker();
}
