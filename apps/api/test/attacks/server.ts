// An API in a process of its own, for attacks that can kill it.
import { startApi } from "../harness.js";
const { url } = await startApi(JSON.parse(process.argv[2] as string));
console.log(`READY ${url}`);
