import {request} from 'node:http';

// The isolated Rust issuer uses this fixed loopback origin.
export const port = 3000;
export function proxyRust(base) {
  const target = new URL(base);
  if (target.hostname !== '127.0.0.1' || target.protocol !== 'http:' || !target.port)
    throw Error('Expected loopback fixture');
  return (req,res,next) => {
    if (!/^\/(api|\.well-known)\//.test(req.url)) return next();
    const upstream = request({hostname:target.hostname, port:target.port,
      method:req.method, path:req.url, headers:{...req.headers,host:'127.0.0.1:'+port}}, reply => {
      res.writeHead(reply.statusCode,reply.headers);
      reply.pipe(res);
    });
    upstream.on('error', () => { res.statusCode=502; res.end(); });
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  };
}
