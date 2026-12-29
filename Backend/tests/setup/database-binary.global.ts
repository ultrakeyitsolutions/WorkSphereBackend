/**
 * Runs once, before any test file: fetches the MongoDB program the tests start, when this
 * machine does not have it yet (every new GitHub runner). The test files themselves run with
 * outside connections refused (isolation.setup.ts), so it cannot be downloaded from there.
 * Nothing of the application is loaded here, and no database is contacted.
 */
import { MongoBinary } from 'mongodb-memory-server-core';

export default async function fetchDatabaseBinary(): Promise<void> {
    await MongoBinary.getPath();
}
