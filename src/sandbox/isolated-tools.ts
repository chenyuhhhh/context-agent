import path from "node:path";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type BashOperations,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { GuardedPolicyContext } from "../tool-policy/guarded-tools.js";
import { applyToolPolicy } from "../tool-policy/guarded-tools.js";
import type { DockerIsolatedBackend } from "./docker-backend.js";

const NODE_READ = "const fs=require('fs');process.stdout.write(fs.readFileSync(process.argv[1]))";
const NODE_ACCESS = "require('fs').accessSync(process.argv[1])";
const NODE_WRITE = "const fs=require('fs');const p=process.argv[1];fs.mkdirSync(require('path').dirname(p),{recursive:true});const b=[];process.stdin.on('data',x=>b.push(x));process.stdin.on('end',()=>fs.writeFileSync(p,Buffer.concat(b)))";
const NODE_MKDIR = "require('fs').mkdirSync(process.argv[1],{recursive:true})";
const NODE_EXISTS = "process.exit(require('fs').existsSync(process.argv[1])?0:3)";
const NODE_STAT = "const s=require('fs').statSync(process.argv[1]);process.stdout.write(s.isDirectory()?'directory':'file')";
const NODE_READDIR = "process.stdout.write(JSON.stringify(require('fs').readdirSync(process.argv[1]).filter(x=>!/^\\.env(?:\\.|$)/i.test(x)&&!/(credential|private.*key|secret.*key)/i.test(x))))";
const NODE_GLOB = String.raw`
const fs=require('fs'),path=require('path');
const [root,pattern,limitText]=process.argv.slice(1),limit=Number(limitText);
function globSource(s){let r='';for(let i=0;i<s.length;i++){const c=s[i];if(c==='*'&&s[i+1]==='*'){r+='.*';i++;}else if(c==='*')r+='[^/]*';else if(c==='?')r+='[^/]';else {if('.+^$(){}|[]'.includes(c))r+=String.fromCharCode(92)+c;else r+=c;}}return r;}
const regex=new RegExp('^'+globSource(pattern)+'$');
const out=[],skip=new Set(['.git','node_modules','dist','build','.next','coverage']);
function walk(dir){if(out.length>=limit)return;for(const e of fs.readdirSync(dir,{withFileTypes:true})){if(skip.has(e.name)||/^\.env(?:\.|$)/i.test(e.name))continue;const full=path.join(dir,e.name),rel=path.relative(root,full).split(path.sep).join('/');if(e.isDirectory())walk(full);else if(regex.test(rel)||regex.test(e.name))out.push(full);if(out.length>=limit)return;}}
walk(root);process.stdout.write(JSON.stringify(out));`;
const NODE_GREP = String.raw`
const fs=require('fs'),path=require('path');
const o=JSON.parse(process.argv[1]),root=process.argv[2],out=[],skip=new Set(['.git','node_modules','dist','build','.next','coverage']);
let re;try{re=new RegExp(o.literal?o.pattern.replace(/[.*+?^$(){}|[\]\\]/g,'\\$&'):o.pattern,o.ignoreCase?'i':'')}catch(e){process.stderr.write(e.message);process.exit(2)}
function globSource(s){let r='';for(let i=0;i<s.length;i++){const c=s[i];if(c==='*'&&s[i+1]==='*'){r+='.*';i++;}else if(c==='*')r+='[^/]*';else if(c==='?')r+='[^/]';else {if('.+^$(){}|[]'.includes(c))r+=String.fromCharCode(92)+c;else r+=c;}}return r;}
const glob=o.glob?new RegExp('^'+globSource(o.glob)+'$'):null;
function walk(p){if(out.length>=o.limit)return;const s=fs.statSync(p);if(s.isDirectory()){for(const e of fs.readdirSync(p,{withFileTypes:true})){if(skip.has(e.name)||/^\.env(?:\.|$)/i.test(e.name)||/(credential|private.*key|secret.*key)/i.test(e.name))continue;walk(path.join(p,e.name));if(out.length>=o.limit)return;}return}if(s.size>1048576)return;const rel=path.relative(root,p).split(path.sep).join('/');if(glob&&!glob.test(rel)&&!glob.test(path.basename(p)))return;let text;try{text=fs.readFileSync(p,'utf8')}catch{return}if(text.includes('\0'))return;const lines=text.replace(/\r/g,'').split('\n');for(let i=0;i<lines.length&&out.length<o.limit;i++){if(!re.test(lines[i]))continue;const a=Math.max(0,i-o.context),b=Math.min(lines.length-1,i+o.context);for(let n=a;n<=b;n++)out.push(rel+(n===i?':':'-')+(n+1)+(n===i?': ':'- ')+lines[n].slice(0,2000));}}
walk(root);process.stdout.write(out.join('\n'));`;

function mimeFor(file: string): string | undefined {
  const extension = path.extname(file).toLowerCase();
  return ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" } as Record<string, string>)[extension];
}

function grepDefinition(root: string, backend: DockerIsolatedBackend): ToolDefinition<any, any, any> {
  return {
    name: "grep", label: "grep (isolated)", description: "Search file contents inside the isolated workspace (respects common ignore and credential exclusions).",
    parameters: Type.Object({ pattern: Type.String(), path: Type.Optional(Type.String()), glob: Type.Optional(Type.String()),
      ignoreCase: Type.Optional(Type.Boolean()), literal: Type.Optional(Type.Boolean()), context: Type.Optional(Type.Number()), limit: Type.Optional(Type.Number()) }),
    async execute(_id, rawParams, signal) {
      const params = rawParams as { pattern: string; path?: string; glob?: string; ignoreCase?: boolean; literal?: boolean; context?: number; limit?: number };
      const target = backend.containerPath(path.resolve(root, params.path || "."));
      const options = { pattern: params.pattern, glob: params.glob, ignoreCase: params.ignoreCase ?? false,
        literal: params.literal ?? false, context: Math.max(0, params.context ?? 0), limit: Math.max(1, params.limit ?? 100) };
      const result = await backend.exec(["node", "-e", NODE_GREP, JSON.stringify(options), target], { signal });
      if (result.exitCode !== 0) return { content: [{ type: "text", text: result.stderr.toString("utf8") || "grep failed" }], details: {}, isError: true };
      return { content: [{ type: "text", text: result.stdout.toString("utf8") || "No matches found" }], details: {} };
    },
  };
}

/** Pi-compatible tools whose filesystem and process operations all cross the Docker boundary. */
export function createIsolatedToolDefinitions(context: GuardedPolicyContext, backend: DockerIsolatedBackend): ToolDefinition[] {
  const root = path.resolve(context.projectRoot);
  const map = (file: string) => backend.containerPath(file);
  const read = async (file: string) => backend.checkedExec(["node", "-e", NODE_READ, map(file)]);
  const access = async (file: string) => { await backend.checkedExec(["node", "-e", NODE_ACCESS, map(file)]); };
  const bashOperations: BashOperations = {
    async exec(command, _cwd, options) {
      const result = await backend.exec(["bash", "-lc", command], { signal: options.signal,
        timeoutMs: options.timeout ? options.timeout * 1000 : undefined, onData: options.onData });
      return { exitCode: result.exitCode };
    },
  };
  const tools: ToolDefinition<any, any, any>[] = [
    createReadToolDefinition(root, { operations: { readFile: read, access, detectImageMimeType: async (file) => mimeFor(file) } }),
    grepDefinition(root, backend),
    createFindToolDefinition(root, { operations: {
      exists: async (file) => (await backend.exec(["node", "-e", NODE_EXISTS, map(file)])).exitCode === 0,
      glob: async (pattern, cwd, options) => {
        const containerRoot = map(cwd);
        const found = JSON.parse((await backend.checkedExec(["node", "-e", NODE_GLOB, containerRoot, pattern, String(options.limit)])).toString("utf8")) as string[];
        return found.map((file) => path.join(cwd, path.posix.relative(containerRoot, file)));
      },
    } }),
    createLsToolDefinition(root, { operations: {
      exists: async (file) => (await backend.exec(["node", "-e", NODE_EXISTS, map(file)])).exitCode === 0,
      stat: async (file) => { const kind = (await backend.checkedExec(["node", "-e", NODE_STAT, map(file)])).toString("utf8"); return { isDirectory: () => kind === "directory" }; },
      readdir: async (file) => JSON.parse((await backend.checkedExec(["node", "-e", NODE_READDIR, map(file)])).toString("utf8")) as string[],
    } }),
    createBashToolDefinition(root, { operations: bashOperations, exposeSessionEnvironment: false }),
    createEditToolDefinition(root, { operations: { readFile: read, access,
      writeFile: async (file, content) => { await backend.checkedExec(["node", "-e", NODE_WRITE, map(file)], { input: content }); } } }),
    createWriteToolDefinition(root, { operations: {
      mkdir: async (directory) => { await backend.checkedExec(["node", "-e", NODE_MKDIR, map(directory)]); },
      writeFile: async (file, content) => { await backend.checkedExec(["node", "-e", NODE_WRITE, map(file)], { input: content }); },
    } }),
  ];
  return applyToolPolicy(tools, { ...context, isolated: true });
}
