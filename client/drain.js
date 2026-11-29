// Entry point of the detached child a Stop hook starts: push what is queued, then exit.
import { drainQueue } from './push.js'

await drainQueue()
