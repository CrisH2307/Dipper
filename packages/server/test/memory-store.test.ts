import { MemoryStores } from '../src/store/memory.ts'
import { storeContract } from './store-contract.ts'

storeContract('memory', (run) => {
  const stores = new MemoryStores()
  run(stores, (docName) => stores.archiveOf(docName))
})
