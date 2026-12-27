import { createAgentServer } from "../../dist/server.js";
import { createAgentRouteAdapter } from "../../dist/runtime/agent-adapter.js";
import { OPTIONAL_CAPABILITIES, REQUIRED_CAPABILITIES } from "../../../agent-contract/dist/index.js";

const app = createAgentServer({
  token: "project-process-test",
  agent: createAgentRouteAdapter(),
  version: { protocolVersion: 1, serverVersion: "0.2.0", piVersion: "1.11.0", piRevision: "968e93846beaa5c881d32ed95dd8b7be072e323f", capabilities: [...REQUIRED_CAPABILITIES, ...OPTIONAL_CAPABILITIES] },
});
await app.listen("127.0.0.1", 0);
process.send({ port: app.address().port });
