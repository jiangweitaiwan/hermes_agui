import { createServer } from "vite";
import react from "@vitejs/plugin-react";
const server=await createServer({configFile:false,root:process.cwd(),plugins:[react()],server:{port:3043,host:"127.0.0.1"}});
await server.listen();
