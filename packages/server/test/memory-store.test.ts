import { MemoryStores } from '../src/store/memory.ts'
import { storeContract } from './store-contract.ts'

storeContract('memory', (run) => run(new MemoryStores()))
