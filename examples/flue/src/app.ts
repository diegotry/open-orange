import { createAgentRouter } from "@flue/runtime/routing";
import { Hono } from "hono";
import { Translator } from "./agents/translator.ts";

const app = new Hono();

app.route("/agents/translator", createAgentRouter(Translator));

export default app;
