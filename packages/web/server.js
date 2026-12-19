// Starts the adapter-node server (build/index.js) with a request timeout
// that fits a session upload. The Docker image runs this, not index.js.
//
// Node gives a whole request five minutes to arrive, then answers 408 and
// drops it. A session upload streams hundreds of megabytes, which takes
// longer than that on an ordinary home connection, and adapter-node has no
// setting for it. REQUEST_TIMEOUT (request-timeout.js) raises the limit
// without turning it off, so a request that stalls is still dropped in the
// end; headers keep HEADERS_TIMEOUT (Node's 60 seconds).
import { requestTimeoutMs } from "./request-timeout.js";

const timeout = requestTimeoutMs(process.env.REQUEST_TIMEOUT);
const { server } = await import("./build/index.js");
// build/index.js has only asked to listen, so this is set before the first
// connection; Node reads it on every check.
server.server.requestTimeout = timeout;
