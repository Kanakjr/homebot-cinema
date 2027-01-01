// One request forwarded to the streaming server.
const http = require('http');

// The streaming server closes an idle connection after 5 s. Drop ours first, or a request made at that moment is sent down
// a connection that is already closing and fails with "socket hang up" / "read ECONNRESET".
const IDLE_SOCKET_MS = 4000;

function createUpstreamAgent() {
    return new http.Agent({ keepAlive: true, maxSockets: 64, timeout: IDLE_SOCKET_MS });
}

// options: http.request options. onResponse(proxyRes) writes the answer to `res`.
function forward(req, res, options, onResponse, log = console.error) {
    // the viewer may already have left (the torrent warm-up can take seconds): 'close' has fired and will not fire again
    if (res.destroyed) return;

    const repeatable = (req.method === 'GET' || req.method === 'HEAD')
        && !Number(req.headers['content-length']) && !req.headers['transfer-encoding'];
    let clientGone = false;
    let proxyReq;

    const send = (mayRetry) => {
        let answered = false;
        proxyReq = http.request(options, (proxyRes) => {
            answered = true;
            // upstream dying mid-body: pipe() would leave the viewer's response open for ever
            proxyRes.on('error', (err) => {
                if (clientGone) return;
                log('[Streaming Proxy Error]:', `response cut off: ${err.message}`);
                res.destroy();
            });
            onResponse(proxyRes);
        });
        proxyReq.on('error', (err) => {
            // our own abort after the viewer left shows up as "socket hang up"/ECONNRESET: expected, not an error.
            // Errors after the answer started are reported by the response above.
            if (clientGone || answered) return;
            // a reused connection that the streaming server had just closed: once more (bodiless requests only)
            if (mayRetry && proxyReq.reusedSocket && repeatable) return send(false);
            log('[Streaming Proxy Error]:', err.message);
            if (!res.headersSent) {
                res.status(502).json({ error: 'Streaming server unavailable', details: err.message });
            }
        });
        if (repeatable) proxyReq.end();
        else req.pipe(proxyReq, { end: true });
    };

    // Abort the upstream request when the browser goes away (seek, tab close)
    res.on('close', () => {
        if (!res.writableFinished) {
            clientGone = true;
            if (proxyReq) proxyReq.destroy();
        }
    });

    send(true);
}

module.exports = { createUpstreamAgent, forward, IDLE_SOCKET_MS };
