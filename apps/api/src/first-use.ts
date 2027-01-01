import express from 'express'
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js'
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js'
export function challengeRouter(challenge:string){
 const router=express.Router()
 // Never intercept token validation or change discovery for older clients.
 router.use((req,res,next)=>{
  if (req.method !== 'POST' || req.headers.authorization !== undefined ||
      (req.headers['x-cibo-connect'] !== '0.2.6' && req.headers['x-cibo-connect'] !== '0.2.7') || req.headers.origin !== undefined)
    return next('router')
  next()
 })
 router.post('/',express.json({limit:'32kb'}),async(req,res)=>{
  res.set('Cache-Control','private, no-store')
  const server=new McpServer({name:'cibo-drive',version:'0.2.7'})
  const securitySchemes=[{type:'oauth2',scopes:['documents:read']}]
  server.registerTool('connection_status',{
   description:'Connect Cibo Drive to check access before searching documents.',
   annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false},
   _meta:{securitySchemes}
  },async()=>({isError:true,content:[{type:'text',text:'Sign in to Cibo Drive to continue.'}],
   _meta:{'mcp/www_authenticate':[challenge+', error="invalid_token", error_description="Sign in to Cibo Drive to continue"']}}))
  const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true})
  res.once('close',()=>void server.close())
  await server.connect(transport)
  await transport.handleRequest(req,res,req.body)
 })
 return router
}
