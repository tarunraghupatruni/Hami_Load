const fs = require('node:fs');
const { join } = require('node:path');
const { parseEnv } = require('node:util');

async function main() {
  const settings = parseEnv(fs.readFileSync(join(__dirname,'.env'),'utf8'));
  const password = process.env.TEST_PASSWORD;
  const target = Number(settings.HAMI_LOAD_USERS);
  if (!password) throw Error('Set TEST_PASSWORD before validating accounts.');
  if (!Number.isInteger(target) || target < 1 || target > 10000) throw Error('Invalid HAMI_LOAD_USERS.');
  if (settings.BASE_URL !== 'https://admin.hami.care/api/v1') throw Error('Account validation requires production BASE_URL.');
  const source = join(__dirname,'data','patient-emails.txt');
  const destination = join(__dirname,'data','patient-emails-verified.txt');
  const emails = [...new Set(fs.readFileSync(source,'utf8').split(/\r?\n/).map(e=>e.trim().toLowerCase()).filter(Boolean))];
  if (emails.some(email=>!/^(?:user\d+@gmail\.com|k6-[a-z0-9-]+-patient-(?:child|adult|women)-\d+-[a-z0-9]+@[a-z0-9.-]+)$/i.test(email))) {
    throw Error('Only previously generated test patient emails are allowed.');
  }
  const approved = new Set();
  const rejected = new Set();
  const transient = new Set();
  let next = 0;
  let checked = 0;
  let stop = false;
  const delay = ms => new Promise(resolve=>setTimeout(resolve,ms));
  const onInterrupt = () => { stop = true; };
  process.on('SIGINT',onInterrupt);
  // Four workers with a minimum one second per attempt keep the validation rate bounded.
  async function worker() {
    while (!stop && approved.size < target && next < emails.length) {
      const email = emails[next++];
      try {
        const response = await fetch(settings.BASE_URL+'/login',{
          method:'POST',headers:{'content-type':'application/json'},
          body:JSON.stringify({email,password,device:'android'}),
          signal:AbortSignal.timeout(15000),redirect:'error',
        });
        const body = await response.json().catch(()=>({}));
        const auth = body.data ?? body;
        const token = auth.accessToken || auth.access_token || auth.token || auth.tokens?.accessToken;
        if (response.ok && body.status !== false && token) {
          approved.add(email);
        } else if (response.status === 401 || response.status === 403) {
          rejected.add(email);
        } else {
          transient.add(email);
        }
        if (response.status===429 || response.status>=500) await delay(30000);
      } catch (_) {
        transient.add(email);
        await delay(30000);
      }
      checked++;
      if (checked % 100 === 0 || approved.size >= target) {
        fs.writeFileSync(destination,[...approved].slice(0,target).join('\n')+'\n');
        console.log('Checked '+checked+' | verified '+approved.size+' | rejected '+rejected.size+' | temporary failures '+transient.size);
      }
      if (!stop && approved.size < target) await delay(1000);
    }
  }
  try {
    await Promise.all(Array.from({length:4},()=>worker()));
  } finally {
    process.removeListener('SIGINT',onInterrupt);
    fs.writeFileSync(destination,approved.size?[...approved].slice(0,target).join('\n')+'\n':'');
  }
  console.log('Verified '+Math.min(approved.size,target)+' existing test accounts. Roster: '+destination);
  console.log('Invalid credentials: '+rejected.size+' | Temporary failures: '+transient.size);
  if (stop || approved.size < target) {
    console.error('The available verified roster is below the requested VU target. Set HAMI_LOAD_USERS to the verified count or resolve account verification and rerun validation.');
    process.exitCode=1;
  }
}
main().catch(error=>{console.error(error.message);process.exitCode=1});
