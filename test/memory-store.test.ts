import { InMemoryStore } from '../src';
import { storeContract } from './store-contract';

storeContract('in-memory', async () => new InMemoryStore());
