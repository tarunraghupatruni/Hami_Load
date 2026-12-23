const { createReadStream } = require('node:fs');
const { createInterface } = require('node:readline');

async function requestStats(samplesPath) {
  const group = label => ({
    label, times:[], errors:0, httpErrors:0, errorSamples:0, statuses:{},
    sent:0, received:0, sentSamples:0, receivedSamples:0, started:Infinity, ended:-Infinity,
  });
  const groups = new Map();
  const total = group('TOTAL');
  const metrics = new Set(['http_req_duration','http_req_failed','hami_backend_error',
    'hami_backend_payload_sent','hami_backend_payload_received']);
  const stream = createReadStream(samplesPath);
  const input = samplesPath.endsWith('.gz') ? stream.pipe(require('node:zlib').createGunzip({finishFlush:require('node:zlib').constants.Z_SYNC_FLUSH})) : stream;
  const lines = createInterface({input,crlfDelay:Infinity});
  for await (const line of lines) {
    if (!line) continue;
    let sample;
    try { sample = JSON.parse(line); } catch (_) { continue; }
    if (sample.type !== 'Point' || !metrics.has(sample.metric)) continue;
    const {tags, value, time} = sample.data;
    const label = tags?.name;
    if (!label || tags.traffic !== 'backend' || !Number.isFinite(value)) continue;
    for (const bucket of [groups.get(label) || group(label),total]) {
      if (bucket !== total && !groups.has(label)) groups.set(label,bucket);
      switch (sample.metric) {
        case 'http_req_duration': {
          const end = Date.parse(time);
          bucket.times.push(value);
          if (Number.isFinite(end)) {
            bucket.started = Math.min(bucket.started,end-value);
            bucket.ended = Math.max(bucket.ended,end);
          }
          break;
        }
        case 'http_req_failed':
          bucket.httpErrors += value;
          break;
        case 'hami_backend_error':
          bucket.errorSamples++;
          bucket.errors += value;
          if (value) {
            const status = /^\d{1,3}$/.test(tags.status) ? tags.status : '0';
            bucket.statuses[status] = (bucket.statuses[status] || 0) + 1;
          }
          break;
        case 'hami_backend_payload_sent':
          bucket.sent += value;
          bucket.sentSamples++;
          break;
        case 'hami_backend_payload_received':
          bucket.received += value;
          bucket.receivedSamples++;
          break;
      }
    }
  }
  function stats(item) {
    const {label,times,started,ended,statuses} = item;
    const samples = times.length;
    if (!samples) return null;
    times.sort((a,b) => a-b);
    const average = times.reduce((sum,value) => sum+value,0) / samples;
    const percentile = fraction => {
      const rank = (samples-1)*fraction;
      return times[Math.floor(rank)] + (times[Math.ceil(rank)]-times[Math.floor(rank)])*(rank%1);
    };
    const seconds = (ended-started)/1000;
    const errors = item.errorSamples === samples ? item.errors : item.httpErrors;
    return {label,samples,average,min:times[0],max:times[samples-1],
      median:percentile(0.5),p90:percentile(0.9),p95:percentile(0.95),
      stdDev:Math.sqrt(times.reduce((sum,value) => sum+(value-average)**2,0)/samples),
      errors,errorRate:errors/samples,statuses,
      throughput:seconds>0 ? samples/seconds : null,
      receivedKbps:seconds>0 && item.receivedSamples===samples ? item.received/1024/seconds : null,
      sentKbps:seconds>0 && item.sentSamples===samples ? item.sent/1024/seconds : null,
    };
  }
  return [...groups.values()].sort((a,b)=>a.label.localeCompare(b.label)).concat(total).map(stats).filter(Boolean);
}

module.exports = { requestStats };
