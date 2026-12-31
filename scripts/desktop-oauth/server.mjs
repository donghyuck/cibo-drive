import {challengeRouter} from '../../apps/api/dist/first-use.js'
import {reviewer} from '../../apps/api/dist/reviewer.js';import {createHash} from 'node:crypto';
import express from 'express';
import {oauthChallenge,oauthDiscovery,oauthProtocolRoutes} from '../../apps/api/dist/mcp-oauth.js';
import {writeFileSync} from 'node:fs';
const app=express()
const server=app.listen(0,'127.0.0.1',()=>{
 const origin='http://127.0.0.1:'+server.address().port
 app.use((req,res,next)=>{res.on('finish',()=>console.log(req.method,req.path,res.statusCode));next()})
 app.use('/.well-known',oauthDiscovery(origin))
 app.use('/api',reviewer(origin,async()=>{},createHash('sha256').update(process.env.ATLAS_LOCAL).digest('hex')))
 app.use('/api/oauth',oauthProtocolRoutes({origin}))
 app.use('/api/mcp',challengeRouter(oauthChallenge(origin)))
 app.use('/api/mcp',(_,res)=>res.set('WWW-Authenticate',oauthChallenge(origin)).sendStatus(401))
 writeFileSync(process.argv[2],origin)
})
