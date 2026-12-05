import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// Run the real entrypoint and adapter against an isolated, stateful engine. The stub rejects
// unexpected calls; no real Docker engine, configuration, credentials or HTTP endpoints are used.
const dockerStub = `#!/usr/bin/env python3
import json, os, pathlib, sys, time
args=sys.argv[1:]
root=pathlib.Path(os.environ['STUB_STATE'])
def get(name, default=''):
    file=root/name
    return file.read_text() if file.exists() else default
def put(name, value): (root/name).write_text(str(value))
def record(op):
    with open(os.environ['CALLS'], 'a') as file: file.write(json.dumps({'op':op,'args':args,'platformRound':int(get('platform-round','0'))})+'\\n')
if args==['info'] or args==['compose','version']:
    record(args[-1]); sys.exit(0)
if args[:2]==['image','inspect']:
    record('image'); sys.exit(1 if os.environ.get('IMAGE_MISSING')=='1' else 0)
if args[0]=='inspect':
    record('inspect'); print('true 137'); sys.exit(0)
ops=('config','build','pull','ps','logs','stop','up','down','exec')
op=next((arg for arg in args if arg in ops), None)
if op is None: record('unexpected'); sys.exit(1)
record('plan' if '--dry-run' in args else op)
scenario=os.environ.get('SCENARIO','healthy')
project=args[args.index('-p')+1] if '-p' in args else os.environ['NAVFLEET_PROJECT']
mock=any(arg.endswith('docker-compose.demo.yml') for arg in args)
monitoring=any(arg.endswith('docker-compose.monitoring.yml') for arg in args)
services=['nginx','frontend','backend','mongo','mosquitto']+(['sim','mailpit'] if mock else [])
if monitoring: services+=['prometheus','alertmanager','grafana','mongodb-exporter','mosquitto-exporter','nginx-exporter']
if op=='config':
    # Read the fixture as data, then implement Compose's shell-over-env-file precedence.
    env={}
    for line in pathlib.Path(args[args.index('--env-file')+1]).read_text().splitlines():
        key,_,value=line.partition('='); env[key]=value
    env.update(os.environ)
    config={name:{'image':'test-'+name} for name in services}
    for name in ['backend','frontend']+(['sim'] if mock else []): config[name]={'build':{'context':'..'}}
    for name in ['nginx','backend','frontend','mongo','mosquitto','prometheus','alertmanager','grafana']:
        if name in config: config[name]['healthcheck']={'test':['CMD','true']}
    config['backend']['environment']={'ADMIN_USERNAME':env.get('ADMIN_USERNAME','admin'),
        'TELEMETRY_RETENTION_SECONDS':env.get('TELEMETRY_RETENTION_SECONDS','2592000'), 'PORT':'3000', 'REPORT_MAX_RANGE_DAYS':'366'}
    # Populate generated credentials from data rather than an inline username/password pair.
    config['backend']['environment'].update({key:env[key] for key in ('ADMIN_PASSWORD',)})
    if env.get('CONFIG_RUNTIME_HOST_PATH'): config['backend']['volumes']=[{'source':env['CONFIG_RUNTIME_HOST_PATH'],'target':'/runtime-config'}]
    config['nginx']['ports']=[{'target':8080,'published':env.get('HTTP_HOST_PORT','8080'),'host_ip':env.get('TEST_HOST_IP','')}]
    if mock: config['mailpit']['ports']=[{'target':8025,'published':env.get('MAILPIT_HOST_PORT','8025')}]
    if monitoring: config['prometheus']['ports']=[{'target':9090,'published':env.get('PROMETHEUS_HOST_PORT','9090')}]
    print(json.dumps({'name':project,'services':config})); sys.exit(0)
if op in ('build','pull'):
    if os.environ.get('HANG_BUILD')=='1': time.sleep(15)
    count=int(get(op,'0'))+1; put(op,count)
    mode=os.environ.get('BUILD_FAILURE' if op=='build' else 'PULL_FAILURE','none')
    if mode=='none' or mode=='transient' and count>1: sys.exit(0)
    if mode=='compile' or mode=='network_then_compile' and count>1:
        print('error TS2307: Cannot find module'); sys.exit(1)
    if mode=='npm': print('npm error code ECONNRESET\\nnpm error network connection reset'); sys.exit(1)
    if mode=='missing': print('failed to resolve source metadata: manifest unknown'); sys.exit(1)
    print('load metadata for docker.io/library/node:24-alpine')
    print('failed to resolve source metadata: Head "https://registry-1.docker.io/v2/": EOF')
    print(os.environ['ADMIN_PASSWORD'])
    sys.exit(1)
if op=='ps':
    if '-q' in args: print('sim-id'); sys.exit(0)
    round=int(get('round','0'))+1; put('round',round)
    if scenario=='state_timeout': time.sleep(5); sys.exit(1)
    if scenario=='state_error': print('engine unreachable'); sys.exit(1)
    if scenario=='unknown_state': print('[{"Service":"sim","State":"unknown"}]'); sys.exit(0)
    missing=scenario in ('missing','startup_failure','sim_crash','history_timeout') and get('deps')!='started'
    platform=get('platform')=='1' or os.environ.get('CHECK_STALE')=='1'
    proxybad=bool(os.environ.get('STALE_PROXY')) and not get('reloaded') and not get('replacement')
    if platform:
        count=int(get('platform-round','0'))+1; put('platform-round',count)
        if os.environ.get('HANG_PLATFORM_PS')=='1': time.sleep(15)
        if get('reloaded'):
            count=int(get('reload-round','0'))+1; put('reload-round',count)
            proxybad=count<=int(os.environ.get('POST_RELOAD_POLLS','0'))
        if os.environ.get('NEW_NGINX')=='1' and count>=3: proxybad=False
    current=[]
    for name in services+(['sim'] if not mock and os.environ.get('ORPHAN_SIM')=='1' else []):
        if missing and name not in ('backend','nginx','frontend'): continue
        state='exited' if name=='backend' and get('backend')=='stopped' else 'running'
        health='healthy' if name not in ('mailpit','mongodb-exporter','mosquitto-exporter','nginx-exporter') else ''
        exitcode=0
        if name=='sim':
            if scenario in ('catchup','catchup_timeout') and round<6 or scenario=='catchup_timeout': health='starting'
            if scenario=='race' and 3<=round<7: health='starting'
            if scenario=='history_timeout': health='starting'
            if scenario in ('refused','restarting'): state='restarting'; exitcode=3
            if scenario=='stopped_refused' and get('down')!='1':
                state='exited'; health=''; exitcode=3
                race_round=int(os.environ.get('PURGE_RACE_ROUND','3'))
                if os.environ.get('PURGE_RACE')=='1' and round>=race_round:
                    state='running'; health='starting' if round<race_round+4 else 'healthy'; exitcode=0
            if scenario=='sim_crash': state='exited'; health=''; exitcode=137
        if scenario=='platform_timeout' and name=='backend': health='starting'
        identity=name+'-id'
        if platform and name in os.environ.get('UPSTREAM_REPLACE','').split(','): identity=name+'-new'
        if name=='nginx':
            if os.environ.get('NEW_NGINX')=='1' and not platform: continue
            if platform and (os.environ.get('NEW_NGINX')=='1' or get('replacement')): identity='nginx-new'
            if proxybad and os.environ.get('PROXY_HEALTHY')!='1': health='unhealthy'
        if platform and name=='sim' and os.environ.get('PLATFORM_CATCHUP')=='1' and int(get('platform-round'))<3: health='starting'
        if platform and name==os.environ.get('TRANSIENT_UNHEALTHY') and int(get('platform-round'))<3: health='unhealthy'
        if platform and name==os.environ.get('PLATFORM_EXIT'): state='exited'; health=''; exitcode=0
        if platform and name==os.environ.get('CRITICAL_UNHEALTHY'): health='unhealthy'
        current.append({'Service':name,'Name':project+'-'+name+'-1','ID':identity,'State':state,'Health':health,'ExitCode':exitcode})
    if os.environ.get('PS_NDJSON')=='1': print('\\n'.join(json.dumps(item) for item in current))
    else: print(json.dumps(current))
    sys.exit(0)
if op=='logs':
    if get('platform')=='1' and os.environ.get('PLATFORM_SIM_REFUSED')=='1': print('[sim] CatchUpRefused: checkpoint corrupt')
    elif os.environ.get('PURGE_RACE')=='1': print('[sim] catchup running after operator recovery')
    elif scenario=='refused' or scenario=='stopped_refused' and get('down')!='1': print('[sim] refused: no checkpoint, database already holds telemetry')
    elif scenario=='log_refused': print('[sim] CatchUpRefused: no checkpoint')
    elif 'sim' in args: print('[sim] generated history; connected')
    else: print('Opening ipv4 listen socket on port 8883.')
    sys.exit(0)
if '--dry-run' in args:
    if scenario=='plan_error': print('no dry-run support'); sys.exit(1)
    if scenario=='plan_unknown': print(json.dumps({'id':'Container '+project+'-mongo-1','status':'Done','text':'Surprise'})); sys.exit(0)
    names=args[args.index('up')+1:]
    names=[name for name in names if not name.startswith('-')]
    mutate=scenario in ('missing','startup_failure','sim_crash','history_timeout','stop_unconfirmed','stopped_refused') or '--force-recreate' in args
    def event(identity,status,text): print(json.dumps({'id':identity,'status':status,'text':text}))
    if mutate:
        for identity in ['Network '+project+'_data','Volume '+project+'_mongo-data']:
            event(identity,'Working','Creating'); event(identity,'Done','Created')
    for name in names:
        identity='Container '+project+'-'+name+'-1'
        if mutate:
            event(identity,'Working','Recreate' if '--force-recreate' in args else 'Creating')
            event(identity,'Done','Recreated' if '--force-recreate' in args else 'Created')
            event(identity,'Working','Starting'); event(identity,'Done','Started')
        else: event(identity,'Done','Running')
        if name in ('mongo','mosquitto'): event(identity,'Working','Waiting'); event(identity,'Done','Healthy')
    sys.exit(0)
if op=='stop':
    if scenario=='stop_failure': print('stop failed'); sys.exit(1)
    if scenario!='stop_unconfirmed': put('backend','stopped')
    sys.exit(0)
if op=='down': put('down','1'); sys.exit(0)
if op=='up':
    if scenario=='startup_failure': print('startup failed'); sys.exit(1)
    if '--no-deps' in args: put('backend','started'); put('platform','1')
    else: put('deps','started')
    sys.exit(0)
if op=='exec':
    command=args[args.index('exec')+1:]
    if command==['nginx-id','nginx','-t']:
        if os.environ.get('HANG_PROXY')=='test': time.sleep(15)
        if os.environ.get('NGINX_INVALID')=='1': print('invalid config '+os.environ['ADMIN_PASSWORD']); sys.exit(1)
        if os.environ.get('EXTERNAL_REPLACE')=='1': put('replacement','1')
        print('syntax is ok'); sys.exit(0)
    if command==['nginx-id','nginx','-s','reload']:
        if os.environ.get('HANG_PROXY')=='reload': time.sleep(15)
        if os.environ.get('RELOAD_FAILURE')=='1': print('reload failed'); sys.exit(1)
        put('reloaded','1'); sys.exit(0)
    if command and command[0]=='nginx-id' and command[1:2]==['wget']:
        url=command[-1]
        if url=='http://backend:3000/health/ready' and len(command)==6 and command[2]=='-T' and command[4]=='-qO-':
            if os.environ.get('HANG_PROXY')=='backend': time.sleep(15)
            degraded=os.environ.get('DIRECT_DEGRADED')=='1'
            print(json.dumps({'ready':True,'degraded':degraded,'checks':{'store':True,'mongo':True,'mqtt':True,'config':not degraded}})); sys.exit(0)
        if url=='http://frontend:8080/' and len(command)==7 and command[2]=='-T' and command[4:6]==['-qO-','-S']:
            if os.environ.get('HANG_PROXY')=='frontend': time.sleep(15)
            ctype='application/json' if os.environ.get('DIRECT_FRONT_BAD')=='1' else 'text/html; charset=utf-8'
            print('  HTTP/1.1 200 OK\\n  Content-Type: '+ctype+'\\n<html>direct console</html>'); sys.exit(0)
        sys.exit(1)
    if 'inject' in args: put('injected','1')
    elif 'accounts' in args: pass
    elif command[:4]==['-T','backend','wget','-T'] and command[-1]=='http://127.0.0.1:3000/metrics': print('navfleet_up 1\\nnavfleet_devices_total 4\\nnavfleet_ingest_queue_depth 0')
    else: sys.exit(1)
    sys.exit(0)
sys.exit(1)
`;

const curlStub = `#!/usr/bin/env python3
import json, os, pathlib, sys
args=sys.argv[1:]
with open(os.environ['HTTP_CALLS'],'a') as file: file.write(json.dumps(args)+'\\n')
url=args[-1]
code=200; body={}; ctype='application/json'; headers='HTTP/1.1 200 OK\\r\\n'
root=pathlib.Path(os.environ['STUB_STATE'])
def get(name):
    file=root/name
    return file.read_text() if file.exists() else ''
proxybad=bool(os.environ.get('STALE_PROXY')) and not get('reloaded') and not get('replacement')
if get('reloaded'): proxybad=int(get('reload-round') or '0')<=int(os.environ.get('POST_RELOAD_POLLS','0'))
if os.environ.get('NEW_NGINX')=='1' and int(get('platform-round') or '0')>=3: proxybad=False
if os.environ.get('HTTP_FAILURE')=='timeout': print('000 1 ',end=''); sys.exit(28)
if url.endswith('/health/ready'):
    countfile=pathlib.Path(os.environ['STUB_STATE'])/'api-ready'
    count=int(countfile.read_text())+1 if countfile.exists() else 1
    countfile.write_text(str(count))
    degraded=os.environ.get('API_DEGRADED')=='1' or os.environ.get('API_TRANSIENT')=='1' and count<2
    checks={'store':True,'mongo':not degraded,'mqtt':True,'config':True}
    if os.environ.get('API_BAD_CONFIG')=='1': checks['config']=False
    body={'ready':True,'degraded':degraded,'checks':checks}
elif url.endswith('/api/auth/login'):
    request=json.loads(pathlib.Path(args[args.index('--data-binary')+1][1:]).read_text())
    expected=os.environ.get('ADMIN_PASSWORD')
    code=200 if request['password']==expected and request['username']==os.environ.get('ADMIN_USERNAME','admin') else 401
    if os.environ.get('LOGIN_FAILURE')=='1': code=401
    if '-c' in args and code==200: pathlib.Path(args[args.index('-c')+1]).write_text('sensitive-session')
elif '/api/auth/logout' in url: code=204
elif any(url.endswith(route) for route in ['/api/fleet/snapshot','/api/v1/alerts','/api/scenes','/openapi.json','/docs','/scene-maps/']) and '-b' not in args: code=401
elif '/api/fleet/snapshot' in url:
    injected=(pathlib.Path(os.environ['STUB_STATE'])/'injected').exists()
    body={'devices':[{'deviceId':'custom-device','online':os.environ.get('NO_ONLINE')!='1','errorCode':{'code':5701 if injected else 0}}], 'formations':[{'formationId':'custom-group'}]}
elif '/api/scenes/' in url and url.endswith('/overlay'): body={'lanelets':[]}
elif url.endswith('/api/scenes'): body={'items':[{'sceneId':'custom-scene','osmUrl':'/map.osm'},{'sceneId':'no-osm'}]}
elif 'severity=fatal' in url or 'limit=99999' in url: code=400
elif '/history?' in url: body={'items':[{'measurements':{'fusionLoc':{'x':1}}}]}
elif '/reports/availability?' in url: body={'available':True}
elif '/notify/config' in url:
    body={'channels':[] if os.environ.get('NO_CHANNELS')=='1' else [{'id':'custom-webhook','type':'webhook','enabled':True,'configured':True,'severities':['critical']}]}
elif '/notify/log?' in url:
    body={'items':[{'channelId':'custom-webhook','channelType':'webhook','status':'failed' if os.environ.get('SEND_FAILURE')=='1' else 'sent'}]}
    if os.environ.get('SEND_EMAIL')=='1': body['items'].append({'channelId':'custom-mail','channelType':'email','status':'sent'})
elif '/api/v1/messages?' in url: body={'total':1}
elif url.endswith('/api/v1/users'): body={'items':[{'username':name} for name in ['zhaoyun','wugang','xujie']]}
elif url.endswith('/rbac/roles'): body={'roles':[{'name':'报码维护'}]}
elif url.endswith('/rbac/groups'): body={'groups':[{'name':'现场运维组'},{'name':'IT 支持组'}]}
elif url.endswith('/users/zhaoyun/sessions'): body={'items':[{'userAgent':'Edg/131','ip':'10.20.3.21'}]}
elif '/audit?' in url: body={'entries':[{'action':'seed'}]}
elif '/alerts?' in url: body={'items':[]}
elif url.endswith('/docs/index.html'): code=404
elif url.endswith('/docs'): body='swagger-ui'; ctype='text/html'
elif url.endswith('/openapi.json'): body={'openapi':'3.1.0'}
elif '/api/v1/query?' in url: body={'data':{'result':[{'value':[1,'1']}]}}
elif '/api/' not in url and '/health' not in url and '/-/healthy' not in url and not url.endswith('.css'):
    body='<html>console</html>'; ctype='text/html'
if proxybad and url.endswith('/health/ready') and os.environ.get('STALE_PROXY') in ('backend','both'):
    code=200 if os.environ.get('STALE_READY_HTML')=='1' else 502
    body='<html>wrong upstream</html>' if code==200 else 'bad gateway'; ctype='text/html'
if url.endswith('/'):
    if proxybad and os.environ.get('STALE_PROXY') in ('frontend','both'): code=502; body='bad gateway'
    if os.environ.get('FRONT_BAD_TYPE')=='1': ctype='application/json'
    if os.environ.get('FRONT_BAD_BODY')=='1': body='not an HTML page'
if '-H' in args and 'Accept-Encoding: gzip' in args: headers+='Content-Encoding: gzip\\r\\n'
pathlib.Path(args[args.index('-D')+1]).write_text(headers+'Content-Type: '+ctype+'\\r\\n')
pathlib.Path(args[args.index('-o')+1]).write_text(body if isinstance(body,str) else json.dumps(body,separators=(',',':'),ensure_ascii=False))
print(str(code)+' 0.01 '+ctype,end='')
`;

type Call = { op: string; args: string[]; platformRound?: number };
const roots: string[] = [];
const locks: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const lock of locks.splice(0)) rmSync(lock, { recursive: true, force: true });
});

const fixture = (env: Record<string, string> = {}) => {
  const root = mkdtempSync(path.join(tmpdir(), "verify stack "));
  roots.push(root);
  for (const folder of ["scripts", "deploy", "bin", "state", "backend"])
    mkdirSync(path.join(root, folder));
  if (env.SEED_AVAILABLE === "1") {
    const dist = path.join(root, "node_modules/tsx/dist");
    mkdirSync(dist, { recursive: true });
    writeFileSync(path.join(dist, "cli.mjs"), "");
  }
  for (const name of ["verify-stack.sh", "verify-stack.py"])
    copyFileSync(path.resolve(__dirname, "../../scripts", name), path.join(root, "scripts", name));
  for (const name of ["", ".demo", ".monitoring", ".mqtt-tls"])
    writeFileSync(path.join(root, `deploy/docker-compose${name}.yml`), "services: {}\n");
  const password = randomBytes(18).toString("hex");
  writeFileSync(
    path.join(root, "deploy/.env"),
    `ADMIN_PASSWORD=${password}\nHTTP_HOST_PORT=8181\n`,
  );
  for (const [name, source] of [
    ["docker", dockerStub],
    ["curl", curlStub],
    ["git", "#!/usr/bin/env bash\nexit 0\n"],
    [
      "npm",
      `#!/usr/bin/env python3
import json,os,sys
with open(os.environ['CALLS'],'a') as file: file.write(json.dumps({'op':'seed','args':sys.argv[1:]})+'\\n')
print(os.environ['ADMIN_PASSWORD'])
sys.exit(1 if os.environ.get('SEED_FAILURE')=='1' else 0)
`,
    ],
    ["sleep", "#!/usr/bin/env bash\nexit 0\n"],
  ] as const) {
    const file = path.join(root, "bin", name);
    writeFileSync(file, source);
    chmodSync(file, 0o755);
  }
  const project = `verify-${randomBytes(8).toString("hex")}`;
  const lock = `/tmp/navfleet-verify-${project}.lock`;
  locks.push(lock);
  const environment = {
    ...process.env,
    PATH: `${path.join(root, "bin")}${path.delimiter}${process.env.PATH ?? ""}`,
    STUB_STATE: path.join(root, "state"),
    TMPDIR: root,
    CALLS: path.join(root, "calls"),
    HTTP_CALLS: path.join(root, "http-calls"),
    NAVFLEET_PROJECT: project,
    ADMIN_PASSWORD: password,
    ...env,
  };
  const calls = (): Call[] =>
    existsSync(environment.CALLS)
      ? readFileSync(environment.CALLS, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Call)
      : [];
  const http = (): string[][] =>
    existsSync(environment.HTTP_CALLS)
      ? readFileSync(environment.HTTP_CALLS, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string[])
      : [];
  const argv = (args: string[]) => [path.join(root, "scripts/verify-stack.sh"), ...args];
  const run = (args = ["--start-only"]) => {
    const result = spawnSync("bash", argv(args), {
      encoding: "utf8",
      timeout: 35_000,
      env: environment,
    });
    expect(result.error, `${result.stdout}${result.stderr}`).toBeUndefined();
    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
      calls: calls(),
      http: http(),
      operations: calls().map((call) => call.op),
    };
  };
  const runTerminal = (confirmation: string) => {
    const driver = `import json,os,pty,subprocess,sys
master,slave=pty.openpty()
child=subprocess.Popen(sys.argv[2:],stdin=slave,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
os.close(slave)
os.write(master,(sys.argv[1]+'\\n').encode())
out,err=child.communicate(timeout=25)
os.close(master)
print(json.dumps({'status':child.returncode,'output':out+err}))`;
    const result = spawnSync(
      "python3",
      ["-I", "-c", driver, confirmation, "bash", ...argv(["--start-only", "--purge"])],
      {
        env: environment,
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    expect(result.status, result.stderr).toBe(0);
    return { ...(JSON.parse(result.stdout) as { status: number; output: string }), calls: calls() };
  };
  return { root, lock, environment, calls, http, argv, run, runTerminal };
};

const mutations = (calls: Call[]) =>
  calls.filter((call) => ["up", "stop", "down", "exec"].includes(call.op));

const proxyExecs = (calls: Call[]) =>
  calls.filter((call) => call.op === "exec" && call.args.includes("nginx-id"));
const nginxCommands = (calls: Call[]) =>
  proxyExecs(calls)
    .filter((call) => call.args.includes("nginx"))
    .map((call) => call.args.slice(call.args.indexOf("nginx-id") + 1));

describe("bounded proxy recovery", { timeout: 60_000 }, () => {
  it("limits unhealthy tolerance to the explicit platform policy and preserves stopped simulator checks", () => {
    const f = fixture();
    const state = path.join(f.root, "state/policy.json");
    const check = (purpose: string, service: string) =>
      spawnSync(
        "python3",
        ["-I", path.join(f.root, "scripts/verify-stack.py"), "check", state, purpose, service],
        { encoding: "utf8" },
      ).status;
    writeFileSync(
      state,
      JSON.stringify({
        backend: { state: "running", health: "unhealthy", exit: 0, ready: false },
        mongo: { state: "running", health: "unhealthy", exit: 0, ready: false },
        sim: { state: "exited", health: "", exit: 0, ready: false },
      }),
    );
    expect(check("ready", "backend")).toBe(3);
    expect(check("platform-recovering", "backend")).toBe(1);
    expect(check("platform-recovering", "mongo")).toBe(3);
    expect(check("ready", "sim")).toBe(1);
    expect(check("stopped", "sim")).toBe(0);
    expect(check("purgeable", "sim")).toBe(0);
    expect(check("platform-recovering", "sim")).toBe(3);
  });

  it.each(["backend", "frontend", "backend,frontend"])(
    "reloads the surviving stale proxy once after replacing %s without touching dependencies",
    (upstream) => {
      const result = fixture({ UPSTREAM_REPLACE: upstream, STALE_PROXY: "both" }).run();
      expect(result.status, result.output).toBe(0);
      expect(nginxCommands(result.calls)).toEqual([
        ["nginx", "-t"],
        ["nginx", "-s", "reload"],
      ]);
      expect(result.calls.filter((call) => call.op === "up")).toHaveLength(1);
      expect(result.operations).not.toContain("stop");
      expect(result.operations).not.toContain("down");
      const direct = proxyExecs(result.calls).filter((call) => call.args.includes("wget"));
      expect(direct.map((call) => call.args.at(-1))).toEqual([
        "http://backend:3000/health/ready",
        "http://frontend:8080/",
      ]);
      const testIndex = result.calls.findIndex((call) => call.args.includes("-t"));
      const signalIndex = result.calls.findIndex((call) => call.args.includes("reload"));
      expect(result.calls.slice(testIndex + 1, signalIndex).some((call) => call.op === "ps")).toBe(
        true,
      );
      expect(result.http.at(-1)?.at(-1)).toMatch(/\/$/);
    },
  );
  it("waits normally for a new nginx instead of testing or reloading it", () => {
    const result = fixture({
      NEW_NGINX: "1",
      UPSTREAM_REPLACE: "frontend",
      STALE_PROXY: "both",
    }).run();
    expect(result.status, result.output).toBe(0);
    expect(result.calls.filter((call) => call.op === "exec")).toEqual([]);
    expect(
      result.http.filter((call) => call.at(-1)?.endsWith("/health/ready")).length,
    ).toBeGreaterThan(1);
  });
  it("does not reload a healthy unchanged repeated invocation", () => {
    const f = fixture();
    expect(f.run().status).toBe(0);
    const result = f.run();
    expect(result.status, result.output).toBe(0);
    expect(proxyExecs(result.calls)).toEqual([]);
    expect(result.calls.filter((call) => call.op === "up")).toHaveLength(2);
    expect(result.operations).not.toContain("stop");
    expect(result.http.map((call) => new URL(call.at(-1)!).pathname)).toEqual([
      "/health/ready",
      "/",
      "/health/ready",
      "/",
    ]);
  });
  it("recovers an unchanged stale proxy that routes readiness to an HTTP-200 HTML upstream", () => {
    const result = fixture({ STALE_PROXY: "both", STALE_READY_HTML: "1" }).run();
    expect(result.status, result.output).toBe(0);
    expect(nginxCommands(result.calls)).toEqual([
      ["nginx", "-t"],
      ["nginx", "-s", "reload"],
    ]);
    expect(
      proxyExecs(result.calls)
        .filter((call) => call.args.includes("wget"))
        .map((call) => call.args.at(-1)),
    ).toEqual(["http://backend:3000/health/ready", "http://frontend:8080/"]);
    expect(result.http.map((call) => new URL(call.at(-1)!).pathname)).toEqual([
      "/health/ready",
      "/health/ready",
      "/",
    ]);
  });
  it("recovers a frontend-only proxy failure even when nginx and backend health are healthy", () => {
    const result = fixture({ STALE_PROXY: "frontend", PROXY_HEALTHY: "1" }).run();
    expect(result.status, result.output).toBe(0);
    expect(nginxCommands(result.calls)).toEqual([
      ["nginx", "-t"],
      ["nginx", "-s", "reload"],
    ]);
    expect(result.http.map((call) => new URL(call.at(-1)!).pathname)).toEqual([
      "/health/ready",
      "/",
      "/health/ready",
      "/",
    ]);
  });
  it("does not signal a nginx replaced externally after configuration validation", () => {
    const result = fixture({ STALE_PROXY: "frontend", EXTERNAL_REPLACE: "1" }).run();
    expect(result.status, result.output).toBe(0);
    expect(nginxCommands(result.calls)).toEqual([["nginx", "-t"]]);
    expect(result.calls.some((call) => call.args.includes("reload"))).toBe(false);
    expect(result.http.at(-1)?.at(-1)).toMatch(/\/$/);
  });
  it("fails validation without a reload, recreation, leaked credentials or successful --down", () => {
    const f = fixture({ STALE_PROXY: "both", NGINX_INVALID: "1" });
    const result = f.run(["--start-only", "--down"]);
    expect(result.status).toBe(1);
    expect(nginxCommands(result.calls)).toEqual([["nginx", "-t"]]);
    expect(result.output).toContain("配置校验失败");
    expect(result.output).not.toContain(f.environment.ADMIN_PASSWORD);
    expect(result.operations).not.toContain("down");
    expect(result.calls.filter((call) => call.op === "up")).toHaveLength(1);
  });
  it.each(["backend", "frontend", "test", "reload"])(
    "bounds the %s operation by the same recovery deadline",
    (phase) => {
      const result = fixture({
        STALE_PROXY: "frontend",
        HANG_PROXY: phase,
        NAVFLEET_READY_WAIT_SECONDS: "12",
      }).run(["--start-only", "--down"]);
      expect(result.status).toBe(1);
      expect(result.output).toMatch(/超时|等待超过/);
      expect(result.operations).not.toContain("down");
      const commands = nginxCommands(result.calls);
      expect(commands).toHaveLength(phase === "reload" ? 2 : phase === "test" ? 1 : 0);
    },
  );
  it("does not reset the remaining deadline after reloading a still-unhealthy proxy", () => {
    const result = fixture({
      STALE_PROXY: "frontend",
      POST_RELOAD_POLLS: "100",
      NAVFLEET_READY_WAIT_SECONDS: "12",
    }).run(["--start-only", "--down"]);
    expect(result.status).toBe(1);
    expect(nginxCommands(result.calls)).toEqual([
      ["nginx", "-t"],
      ["nginx", "-s", "reload"],
    ]);
    expect(result.operations).not.toContain("down");
    const limits = result.http.map((call) => Number(call[call.indexOf("--max-time") + 1]));
    expect(limits.length).toBeGreaterThan(2);
    for (let index = 1; index < limits.length; index++)
      expect(limits[index]).toBeLessThanOrEqual(limits[index - 1]!);
    for (const call of proxyExecs(result.calls).filter((call) => call.args.includes("wget")))
      expect(Number(call.args[call.args.indexOf("-T") + 1])).toBeLessThanOrEqual(limits[0]!);
  });
  it("bounds platform status queries without reaching a proxy operation", () => {
    const result = fixture({
      STALE_PROXY: "both",
      HANG_PLATFORM_PS: "1",
      NAVFLEET_READY_WAIT_SECONDS: "3",
    }).run();
    expect(result.status).toBe(1);
    expect(result.output).toContain("状态查询失败或超时");
    expect(proxyExecs(result.calls)).toEqual([]);
  });
  it("waits for delayed recovery after a single reload", () => {
    const result = fixture({ STALE_PROXY: "frontend", POST_RELOAD_POLLS: "2" }).run();
    expect(result.status, result.output).toBe(0);
    expect(nginxCommands(result.calls)).toEqual([
      ["nginx", "-t"],
      ["nginx", "-s", "reload"],
    ]);
    expect(result.http.filter((call) => call.at(-1)?.endsWith("/")).length).toBeGreaterThan(2);
  });
  it.each(["backend", "frontend", "nginx"])(
    "waits for transient running/unhealthy %s",
    (service) => {
      const result = fixture({ TRANSIENT_UNHEALTHY: service }).run();
      expect(result.status, result.output).toBe(0);
      expect(nginxCommands(result.calls)).toEqual([]);
    },
  );
  it.each(["backend", "frontend", "nginx", "sim"])(
    "rejects an actual exit-zero %s during platform waiting",
    (service) => {
      const result = fixture({ PLATFORM_EXIT: service, STALE_PROXY: "both" }).run([
        "--start-only",
        "--down",
      ]);
      expect(result.status).toBe(3);
      expect(proxyExecs(result.calls)).toEqual([]);
      expect(result.operations).not.toContain("down");
    },
  );
  it("keeps critical dependency unhealthy failures fatal", () => {
    const result = fixture({ CRITICAL_UNHEALTHY: "mongo", STALE_PROXY: "both" }).run();
    expect(result.status).toBe(3);
    expect(proxyExecs(result.calls)).toEqual([]);
  });
  it.each(["DIRECT_DEGRADED", "DIRECT_FRONT_BAD"])(
    "does not reload for unhealthy direct upstreams (%s)",
    (flag) => {
      const result = fixture({
        STALE_PROXY: "frontend",
        [flag]: "1",
        NAVFLEET_READY_WAIT_SECONDS: "6",
      }).run();
      expect(result.status).toBe(1);
      expect(nginxCommands(result.calls)).toEqual([]);
      expect(proxyExecs(result.calls).some((call) => call.args.includes("wget"))).toBe(true);
    },
  );
  it("check-only retains strict unhealthy refusal without entering the recovery policy", () => {
    const result = fixture({ STALE_PROXY: "both", CHECK_STALE: "1" }).run(["--check-only"]);
    expect(result.status).toBe(3);
    expect(mutations(result.calls)).toEqual([]);
    expect(result.http).toEqual([]);
  });
  it("check-only diagnoses a stale frontend but never validates or reloads nginx", () => {
    const result = fixture({
      STALE_PROXY: "frontend",
      PROXY_HEALTHY: "1",
      CHECK_STALE: "1",
      NAVFLEET_READY_WAIT_SECONDS: "4",
    }).run(["--check-only"]);
    expect(result.status).toBe(1);
    expect(mutations(result.calls)).toEqual([]);
    expect(result.http.some((call) => call.at(-1)?.endsWith("/"))).toBe(true);
    expect(result.http.some((call) => call.at(-1)?.endsWith("/api/auth/login"))).toBe(false);
  });
  it.each(["FRONT_BAD_TYPE", "FRONT_BAD_BODY"])(
    "blocks seed and login on an HTTP-200 non-HTML homepage (%s)",
    (flag) => {
      const result = fixture({
        [flag]: "1",
        SEED_AVAILABLE: "1",
        NAVFLEET_READY_WAIT_SECONDS: "6",
      }).run(["--down"]);
      expect(result.status).toBe(1);
      expect(result.operations).not.toContain("seed");
      expect(result.operations).not.toContain("down");
      expect(result.http.some((call) => call.at(-1)?.endsWith("/"))).toBe(true);
      expect(result.http.some((call) => call.at(-1)?.includes("/api/auth/"))).toBe(false);
    },
  );
  it("start-only also requires an HTML homepage before succeeding", () => {
    const result = fixture({ FRONT_BAD_TYPE: "1", NAVFLEET_READY_WAIT_SECONDS: "6" }).run();
    expect(result.status).toBe(1);
    expect(result.http.some((call) => call.at(-1)?.endsWith("/"))).toBe(true);
    expect(result.operations).not.toContain("seed");
  });
  it("refuses newly detected simulator history failure before probing or signaling a proxy", () => {
    const result = fixture({ STALE_PROXY: "both", PLATFORM_SIM_REFUSED: "1" }).run();
    expect(result.status).toBe(3);
    expect(proxyExecs(result.calls)).toEqual([]);
    expect(result.http).toEqual([]);
    expect(result.output).toContain("模拟器拒绝回填");
  });
  it("waits for a newly active catch-up before any proxy probes or recovery", () => {
    const result = fixture({ STALE_PROXY: "both", PLATFORM_CATCHUP: "1" }).run();
    expect(result.status, result.output).toBe(0);
    expect(proxyExecs(result.calls).every((call) => (call.platformRound ?? 0) >= 3)).toBe(true);
    expect(nginxCommands(result.calls)).toEqual([
      ["nginx", "-t"],
      ["nginx", "-s", "reload"],
    ]);
    expect(result.operations).not.toContain("down");
  });
});

describe("stack image preparation", { timeout: 60_000 }, () => {
  it.each([[], ["--down"], ["--fresh"], ["--purge"]])(
    "never changes existing resources when metadata requests fail with %j",
    (...args: string[]) => {
      const f = fixture({ BUILD_FAILURE: "network" });
      const result = f.run(["--start-only", ...args]);
      expect(result.status).toBe(1);
      expect(result.operations.filter((op) => op === "build")).toHaveLength(3);
      expect(mutations(result.calls)).toEqual([]);
      expect(result.output).toContain("未停止或重建已有服务");
      expect(result.output).toContain("不能解决 Docker Hub");
      expect(result.output).not.toContain(f.environment.ADMIN_PASSWORD);
    },
  );
  it("retries transient metadata failure, then prepares runtime images before lifecycle changes", () => {
    const result = fixture({ BUILD_FAILURE: "transient", SCENARIO: "missing" }).run();
    expect(result.status, result.output).toBe(0);
    expect(result.operations.filter((op) => ["build", "pull", "stop", "up"].includes(op))).toEqual([
      "build",
      "build",
      "pull",
      "stop",
      "up",
      "up",
    ]);
  });
  it("does not stop services if runtime image downloads fail", () => {
    const result = fixture({ PULL_FAILURE: "network" }).run(["--start-only", "--down"]);
    expect(result.operations.filter((op) => op === "pull")).toHaveLength(3);
    expect(mutations(result.calls)).toEqual([]);
    expect(result.output).toContain("Docker 镜像仓库访问失败");
  });
  it.each(["compile", "missing", "network_then_compile", "npm"])(
    "classifies only the current %s failure",
    (mode) => {
      const result = fixture({ BUILD_FAILURE: mode }).run();
      expect(result.status).toBe(1);
      expect(mutations(result.calls)).toEqual([]);
      expect(result.operations.filter((op) => op === "build")).toHaveLength(
        mode === "npm" ? 3 : mode === "network_then_compile" ? 2 : 1,
      );
      if (mode === "npm") expect(result.output).toContain("npm 下载网络失败");
      if (mode === "compile" || mode === "network_then_compile")
        expect(result.output).not.toContain("Docker 镜像仓库访问失败");
    },
  );
  it("fails --no-build before stopping services when an application image is missing", () => {
    const result = fixture({ IMAGE_MISSING: "1" }).run(["--no-build", "--start-only", "--fresh"]);
    expect(result.status).toBe(1);
    expect(result.operations).not.toContain("build");
    expect(result.operations).not.toContain("pull");
    expect(mutations(result.calls)).toEqual([]);
  });
});

describe("stack lifecycle and modes", { timeout: 60_000 }, () => {
  it("reuses healthy dependencies, accepts NDJSON and no-healthcheck services, and uses --no-deps", () => {
    const result = fixture({ PS_NDJSON: "1" }).run(["--no-build", "--start-only", "--monitoring"]);
    expect(result.status, result.output).toBe(0);
    expect(result.operations).not.toContain("build");
    expect(result.operations).not.toContain("stop");
    expect(result.http.map((args) => new URL(args.at(-1)!).pathname)).toEqual([
      "/health/ready",
      "/",
    ]);
    const up = result.calls.filter((call) => call.op === "up");
    expect(up).toHaveLength(1);
    expect(up[0]!.args).toContain("--no-deps");
    expect(up[0]!.args).not.toContain("--force-recreate");
    expect(up[0]!.args).toContain("mongodb-exporter");
    expect(up[0]!.args).not.toContain("sim");
  });
  it("stops and confirms backend before changing dependencies, then starts platform separately", () => {
    const result = fixture({ SCENARIO: "missing" }).run();
    expect(result.status, result.output).toBe(0);
    const stop = result.calls.findIndex((call) => call.op === "stop");
    const firstUp = result.calls.findIndex((call) => call.op === "up");
    expect(result.calls[stop]!.args.slice(-2)).toEqual(["stop", "backend"]);
    expect(result.calls.slice(stop + 1, firstUp).some((call) => call.op === "ps")).toBe(true);
    expect(result.calls[firstUp]!.args).toContain("sim");
    expect(result.calls[firstUp]!.args).not.toContain("--force-recreate");
    expect(result.calls.filter((call) => call.op === "up")[1]!.args).toContain("--no-deps");
  });
  it("makes force recreation explicit", () => {
    const result = fixture().run(["--start-only", "--recreate"]);
    expect(result.status, result.output).toBe(0);
    for (const call of result.calls.filter((call) => call.op === "up"))
      expect(call.args).toContain("--force-recreate");
  });
  it.each(["catchup", "race"])("protects %s during fresh and recreate requests", (scenario) => {
    const result = fixture({ SCENARIO: scenario }).run(["--start-only", "--fresh", "--recreate"]);
    expect(result.status, result.output).toBe(0);
    expect(result.operations).not.toContain("down");
    const up = result.calls.filter((call) => call.op === "up");
    expect(up).toHaveLength(1);
    expect(up[0]!.args).toContain("--no-deps");
    expect(up[0]!.args).not.toContain("sim");
    expect(result.output).toContain("已有 sim 正在回填");
  });
  it("does not purge an existing active backfill even without a terminal", () => {
    const result = fixture({ SCENARIO: "catchup" }).run(["--start-only", "--purge"]);
    expect(result.status, result.output).toBe(0);
    expect(result.operations).not.toContain("down");
  });
  it("refuses noninteractive purge before mutations", () => {
    const result = fixture().run(["--start-only", "--purge"]);
    expect(result.status).toBe(1);
    expect(mutations(result.calls)).toEqual([]);
    expect(result.output).toContain("交互终端");
  });
  it("requires the exact project name for interactive purge", () => {
    const mismatch = fixture().runTerminal("not-the-project");
    expect(mismatch.status).toBe(1);
    expect(mutations(mismatch.calls)).toEqual([]);
    const f = fixture();
    const accepted = f.runTerminal(f.environment.NAVFLEET_PROJECT);
    expect(accepted.status, accepted.output).toBe(0);
    const down = accepted.calls.find((call) => call.op === "down")!;
    expect(down.args).toContain("-v");
    const imageReady = accepted.calls.findIndex((call) => call.op === "pull");
    expect(accepted.calls.findIndex((call) => call.op === "down")).toBeGreaterThan(imageReady);
  });
  it("preserves a stopped refused simulator during ordinary startup and unconfirmed purge", () => {
    const ordinary = fixture({ SCENARIO: "stopped_refused" }).run();
    expect(ordinary.status).toBe(3);
    expect(mutations(ordinary.calls)).toEqual([]);
    const unconfirmed = fixture({ SCENARIO: "stopped_refused" }).run(["--start-only", "--purge"]);
    expect(unconfirmed.status).toBe(1);
    expect(mutations(unconfirmed.calls)).toEqual([]);
    const mismatch = fixture({ SCENARIO: "stopped_refused" }).runTerminal("wrong-project");
    expect(mismatch.status).toBe(1);
    expect(mutations(mismatch.calls)).toEqual([]);
  });
  it("permits explicit confirmed purge recovery of a stopped refused simulator only after images are ready", () => {
    const f = fixture({ SCENARIO: "stopped_refused" });
    const result = f.runTerminal(f.environment.NAVFLEET_PROJECT);
    expect(result.status, result.output).toBe(0);
    const stop = result.calls.findIndex((call) => call.op === "stop");
    const pull = result.calls.findIndex((call) => call.op === "pull");
    const down = result.calls.findIndex((call) => call.op === "down");
    expect(stop).toBeGreaterThan(pull);
    expect(down).toBeGreaterThan(stop);
    expect(result.calls[down]!.args).toContain("-v");
    expect(result.calls.slice(stop + 1, down).some((call) => call.op === "ps")).toBe(true);
    expect(result.calls.filter((call) => call.op === "up")).toHaveLength(2);
  });
  it("does not stop or purge a stopped refused simulator when image preparation fails", () => {
    const f = fixture({ SCENARIO: "stopped_refused", BUILD_FAILURE: "network" });
    const result = f.runTerminal(f.environment.NAVFLEET_PROJECT);
    expect(result.status).toBe(1);
    expect(mutations(result.calls)).toEqual([]);
    expect(result.output).toContain("未停止或重建已有服务");
  });
  it("does not purge a simulator that may be restarting into active catch-up even with a terminal", () => {
    const f = fixture({ SCENARIO: "restarting" });
    const result = f.runTerminal(f.environment.NAVFLEET_PROJECT);
    expect(result.status).toBe(3);
    expect(mutations(result.calls)).toEqual([]);
  });
  it.each(["3", "5"])(
    "rechecks stopped purge recovery at round %s and preserves newly active catch-up after confirmation",
    (round) => {
      const f = fixture({ SCENARIO: "stopped_refused", PURGE_RACE: "1", PURGE_RACE_ROUND: round });
      const result = f.runTerminal(f.environment.NAVFLEET_PROJECT);
      expect(result.status, result.output).toBe(0);
      expect(result.calls.some((call) => call.op === "down")).toBe(false);
      const up = result.calls.filter((call) => call.op === "up");
      expect(up).toHaveLength(1);
      expect(up[0]!.args).toContain("--no-deps");
      expect(up[0]!.args).not.toContain("sim");
      expect(result.output).toContain("已有 sim 正在回填");
    },
  );
  it.each(["stop_unconfirmed", "plan_unknown", "plan_error"])("fails closed for %s", (scenario) => {
    const result = fixture({ SCENARIO: scenario }).run();
    expect(result.status).toBe(1);
    expect(result.operations).not.toContain("up");
    expect(result.operations).not.toContain("down");
    if (scenario !== "stop_unconfirmed") expect(result.operations).not.toContain("stop");
  });
  it("keeps containers after startup failure even with --down", () => {
    const result = fixture({ SCENARIO: "startup_failure" }).run(["--start-only", "--down"]);
    expect(result.status).toBe(1);
    expect(result.operations).not.toContain("down");
  });
  it("runs --down only after normal successful completion", () => {
    const result = fixture().run(["--start-only", "--down"]);
    expect(result.status, result.output).toBe(0);
    expect(result.operations.at(-1)).toBe("down");
  });
  it("check-only never builds, changes composition, seeds or injects", () => {
    const result = fixture().run(["--check-only"]);
    expect(result.status, result.output).toBe(0);
    expect(result.operations).not.toContain("build");
    expect(result.operations).not.toContain("pull");
    expect(result.operations).not.toContain("plan");
    expect(
      result.calls.filter((call) => call.op === "exec").every((call) => call.args.includes("wget")),
    ).toBe(true);
    expect(result.calls.filter((call) => ["up", "stop", "down"].includes(call.op))).toEqual([]);
    expect(result.http.some((args) => args.at(-1)?.endsWith("/api/auth/login"))).toBe(true);
    expect(result.http.some((args) => args.at(-1)?.includes("/history?"))).toBe(true);
    expect(result.http.some((args) => args.at(-1)?.includes("/reports/availability?"))).toBe(true);
  });
  it("no-mock starts only the base dependencies", () => {
    const result = fixture({ SCENARIO: "missing" }).run(["--start-only", "--no-mock"]);
    expect(result.status, result.output).toBe(0);
    expect(
      result.calls.filter((call) => call.op === "up").every((call) => !call.args.includes("sim")),
    ).toBe(true);
  });
  it("preserves an orphan simulator backfill with --no-mock and --fresh", () => {
    const result = fixture({ SCENARIO: "catchup", ORPHAN_SIM: "1" }).run([
      "--start-only",
      "--no-mock",
      "--fresh",
    ]);
    expect(result.status, result.output).toBe(0);
    expect(result.operations).not.toContain("down");
    expect(result.calls.filter((call) => call.op === "up")).toHaveLength(1);
    expect(result.calls.find((call) => call.op === "up")!.args).toContain("--no-deps");
  });
  it("full verification seeds before business checks and proves real event, email and monitoring paths", () => {
    const f = fixture({
      SEED_AVAILABLE: "1",
      SEND_EMAIL: "1",
      TELEMETRY_RETENTION_SECONDS: "86400",
    });
    mkdirSync(path.join(f.root, "deploy/mosquitto/certs"), { recursive: true });
    for (const name of ["ca.crt", "server.crt", "server.key"])
      writeFileSync(path.join(f.root, "deploy/mosquitto/certs", name), "test-certificate");
    const result = f.run(["--mqtt-tls", "--monitoring"]);
    expect(result.status, result.output).toBe(0);
    expect(result.operations).toContain("seed");
    expect(result.calls.some((call) => call.op === "exec" && call.args.includes("accounts"))).toBe(
      true,
    );
    expect(result.calls.some((call) => call.op === "exec" && call.args.includes("inject"))).toBe(
      true,
    );
    expect(result.output.indexOf("[开始] 演示账号")).toBeLessThan(
      result.output.indexOf("[开始] 业务验收"),
    );
    expect(result.http.some((args) => args.at(-1)?.includes("/api/v1/messages?"))).toBe(true);
    expect(result.http.filter((args) => args.at(-1)?.includes("/api/v1/query?"))).toHaveLength(4);
    expect(result.http.some((args) => args.at(-1)?.includes("/custom-scene/overlay"))).toBe(true);
    expect(result.http.some((args) => args.at(-1)?.includes("/no-osm/overlay"))).toBe(false);
    const report = result.http.find((args) => args.at(-1)?.includes("/reports/availability?"))!;
    expect(Number(report[report.indexOf("--max-time") + 1])).toBeGreaterThanOrEqual(180);
    const query = new URL(report.at(-1)!);
    const span =
      Date.parse(query.searchParams.get("to")!) - Date.parse(query.searchParams.get("from")!);
    expect(span).toBeLessThanOrEqual(86_400_000);
    expect(span).toBeGreaterThan(86_390_000);
    expect(result.output).not.toContain(f.environment.ADMIN_PASSWORD);
  });
  it("allows full --no-seed verification without host seed dependencies", () => {
    const result = fixture().run(["--no-seed"]);
    expect(result.status, result.output).toBe(0);
    expect(result.operations).not.toContain("seed");
    expect(result.calls.some((call) => call.op === "exec" && call.args.includes("inject"))).toBe(
      true,
    );
  });
  it("does not pretend an unconfigured notification channel delivered an event", () => {
    const result = fixture({ NO_CHANNELS: "1" }).run(["--no-seed"]);
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain("没有已配置且订阅 critical 的启用渠道");
    expect(result.http.some((args) => args.at(-1)?.includes("/notify/log?"))).toBe(false);
  });
  it("keeps the stack when seed or real event delivery fails", () => {
    const seed = fixture({ SEED_AVAILABLE: "1", SEED_FAILURE: "1" }).run(["--down"]);
    expect(seed.status).toBe(1);
    expect(seed.operations).not.toContain("down");
    expect(seed.http.map((args) => new URL(args.at(-1)!).pathname)).toEqual(["/health/ready", "/"]);
    const sends = fixture({ SEND_FAILURE: "1" }).run(["--no-seed", "--down"]);
    expect(sends.status).toBe(1);
    expect(sends.output).toContain("有外发失败");
    expect(sends.operations).not.toContain("down");
  });
  it("preflights missing seed dependencies and TLS certificates without lifecycle changes", () => {
    const seed = fixture().run([]);
    expect(seed.status).toBe(1);
    expect(mutations(seed.calls)).toEqual([]);
    const tls = fixture().run(["--start-only", "--mqtt-tls"]);
    expect(tls.status).toBe(1);
    expect(mutations(tls.calls)).toEqual([]);
  });
  it.each(["--start-only", "--no-build", "--recreate", "--fresh", "--purge", "--down"])(
    "rejects --check-only %s without accessing Docker",
    (flag) => {
      const result = fixture().run(["--check-only", flag]);
      expect(result.status).toBe(1);
      expect(result.calls).toEqual([]);
      expect(result.output).toContain("参数冲突");
    },
  );
  it("rejects fresh plus purge and unknown arguments", () => {
    expect(fixture().run(["--fresh", "--purge"]).calls).toEqual([]);
    expect(fixture().run(["--surprise"]).status).toBe(1);
  });
  it("prints complete Chinese help without accessing Docker", () => {
    const result = fixture().run(["--help"]);
    expect(result.status, result.output).toBe(0);
    expect(result.calls).toEqual([]);
    for (const flag of ["--start-only", "--no-build", "--recreate", "--check-only", "--purge"])
      expect(result.output).toContain(flag);
    expect(result.output).toContain("默认完整历史");
    expect(result.output).not.toContain("set -uo");
  });
});

describe("bounded waits, credentials and concurrency", { timeout: 60_000 }, () => {
  it("does not silently skip complete demo data verification when there are no online targets", () => {
    const result = fixture({ NO_ONLINE: "1" }).run(["--no-seed", "--down"]);
    expect(result.status).toBe(1);
    expect(result.output).toContain("没有可用于完整验收的在线非急停设备");
    expect(result.operations).not.toContain("down");
    expect(result.calls.some((call) => call.op === "exec" && call.args.includes("inject"))).toBe(
      false,
    );
    const start = fixture({ NO_ONLINE: "1" }).run();
    expect(start.status, start.output).toBe(0);
    expect(start.http.map((call) => new URL(call.at(-1)!).pathname)).toEqual([
      "/health/ready",
      "/",
    ]);
  });
  it.each([["--start-only", "--down"], ["--down"], ["--check-only"]])(
    "does not seed, log in or tear down an HTTP-200 degraded stack in mode %j",
    (...args: string[]) => {
      const result = fixture({
        API_DEGRADED: "1",
        SEED_AVAILABLE: "1",
        // This case must reach the HTTP barrier; short recovery-deadline tests are separate.
        NAVFLEET_READY_WAIT_SECONDS: "12",
      }).run(args);
      expect(result.status).toBe(1);
      expect(result.output).toContain("API 就绪等待超过");
      expect(result.operations).not.toContain("seed");
      expect(result.operations).not.toContain("down");
      expect(result.http.length).toBeGreaterThan(0);
      expect(result.http.every((call) => call.at(-1)?.endsWith("/health/ready"))).toBe(true);
      expect(nginxCommands(result.calls)).toEqual([]);
      expect(
        result.calls.some(
          (call) =>
            call.op === "exec" && (call.args.includes("inject") || call.args.includes("accounts")),
        ),
      ).toBe(false);
    },
  );
  it("requires every effective readiness dependency, including configuration, to be true", () => {
    const result = fixture({ API_BAD_CONFIG: "1", NAVFLEET_READY_WAIT_SECONDS: "6" }).run();
    expect(result.status).toBe(1);
    expect(result.output).toContain("API 就绪等待超过");
  });
  it("waits for transient API degradation without recording a failed check or writing sessions", () => {
    const result = fixture({ API_TRANSIENT: "1" }).run();
    expect(result.status, result.output).toBe(0);
    expect(result.http.map((call) => new URL(call.at(-1)!).pathname)).toEqual([
      "/health/ready",
      "/health/ready",
      "/",
    ]);
    expect(nginxCommands(result.calls)).toEqual([]);
    expect(result.output).toContain("失败 0");
  });
  it.each(["refused", "restarting", "log_refused", "sim_crash"])(
    "preserves %s failures and returns crash code 3",
    (scenario) => {
      const result = fixture({ SCENARIO: scenario }).run(["--start-only", "--down"]);
      expect(result.status).toBe(3);
      expect(result.operations).not.toContain("down");
      expect(result.http).toEqual([]);
      if (scenario === "sim_crash") expect(result.output).toContain("OOM");
    },
  );
  it.each(["history_timeout", "platform_timeout", "catchup_timeout"])(
    "does not proceed to authentication after %s",
    (scenario) => {
      const result = fixture({
        SCENARIO: scenario,
        NAVFLEET_HISTORY_WAIT_SECONDS: "1",
        NAVFLEET_READY_WAIT_SECONDS: "1",
      }).run(["--no-seed", "--down"]);
      expect(result.status).toBe(1);
      expect(result.http).toEqual([]);
      expect(result.operations).not.toContain("down");
    },
  );
  it.each(["unknown_state", "state_error", "state_timeout"])(
    "fails state reads for %s before mutations",
    (scenario) => {
      const result = fixture({ SCENARIO: scenario, NAVFLEET_STATE_TIMEOUT_SECONDS: "1" }).run();
      expect(result.status).toBe(1);
      expect(mutations(result.calls)).toEqual([]);
    },
  );
  it("parses special-character credentials and shell port precedence, then removes sensitive files", () => {
    const password = `${randomBytes(12).toString("hex")} "\\$#'`;
    const f = fixture({
      ADMIN_PASSWORD: password,
      ADMIN_USERNAME: 'operator "name',
      HTTP_HOST_PORT: "8383",
    });
    const result = f.run(["--check-only", "--monitoring"]);
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain("http://127.0.0.1:8383");
    expect(result.output).not.toContain(password);
    expect(existsSync(f.lock)).toBe(false);
    for (const args of result.http) {
      expect(args).toContain("--connect-timeout");
      expect(args).toContain("--max-time");
      expect(args).toContain("--disable");
      expect(args[args.indexOf("--noproxy") + 1]).toBe("*");
    }
    const logdir = result.output.match(/日志：([^\n]+)/)?.[1];
    expect(logdir).toBeDefined();
    expect(existsSync(path.join(logdir!, "config.json"))).toBe(false);
    expect(existsSync(path.join(logdir!, "cookies"))).toBe(false);
    expect(existsSync(path.join(logdir!, "login.json"))).toBe(false);
  });
  it.each(["::1", "::"])("honors IPv6 bind %s and rejects ranged host ports", (host) => {
    expect(fixture({ TEST_HOST_IP: host }).run().output).toContain("http://[::1]:8181");
    const bad = fixture({ HTTP_HOST_PORT: "8080-8082" }).run();
    expect(bad.status).toBe(1);
    expect(mutations(bad.calls)).toEqual([]);
  });
  it("validates a runtime configuration mount with spaces before lifecycle changes", () => {
    const f = fixture();
    const directory = path.join(f.root, "runtime config");
    mkdirSync(directory);
    writeFileSync(path.join(directory, "vehicles.json"), "[]");
    writeFileSync(path.join(directory, "scenes.json"), "[]");
    Object.assign(f.environment, { CONFIG_RUNTIME_HOST_PATH: directory });
    expect(f.run().status).toBe(0);
    const missing = fixture({ CONFIG_RUNTIME_HOST_PATH: path.join(f.root, "missing") }).run();
    expect(missing.status).toBe(1);
    expect(mutations(missing.calls)).toEqual([]);
  });
  it("stops authenticated checks immediately when login fails", () => {
    const result = fixture({ LOGIN_FAILURE: "1" }).run(["--check-only"]);
    expect(result.status).toBe(1);
    expect(result.http.filter((args) => args.at(-1)?.endsWith("/api/auth/login"))).toHaveLength(2);
    expect(result.http.some((args) => args.at(-1)?.endsWith("/api/auth/me"))).toBe(false);
  });
  it("reports HTTP timeout without retrying login or performing successful --down", () => {
    const result = fixture({ HTTP_FAILURE: "timeout", NAVFLEET_READY_WAIT_SECONDS: "6" }).run([
      "--no-seed",
      "--down",
    ]);
    expect(result.status).toBe(1);
    expect(result.output).toContain("API 就绪等待超过");
    expect(result.operations).not.toContain("down");
    expect(proxyExecs(result.calls)).toEqual([]);
  });
  it("rejects a same-project concurrent invocation without stealing its lock", () => {
    const f = fixture();
    mkdirSync(f.lock);
    writeFileSync(path.join(f.lock, "owner"), "existing-owner\n");
    const result = f.run();
    expect(result.status).toBe(1);
    expect(result.calls).toEqual([]);
    expect(readFileSync(path.join(f.lock, "owner"), "utf8")).toBe("existing-owner\n");
  });
  it("bounds every polling state query and simulator log read", () => {
    const result = fixture({ SCENARIO: "catchup" }).run();
    expect(result.status, result.output).toBe(0);
    for (const call of result.calls.filter((call) => call.op === "ps")) {
      expect(call.args).toContain("--all");
      expect(call.args).toContain("--format");
      expect(call.args).toContain("json");
      expect(call.args).not.toContain("-q");
    }
    for (const call of result.calls.filter((call) => call.op === "logs")) {
      expect(call.args).toContain("--tail");
      expect(call.args).toContain("40");
    }
  });
  it("cancels this run's slow CLI on SIGTERM without lifecycle changes or a stale lock", async () => {
    const f = fixture({ HANG_BUILD: "1" });
    const child = spawn("bash", f.argv(["--start-only", "--down"]), { env: f.environment });
    child.stdout.resume();
    child.stderr.resume();
    const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
    try {
      await expect
        .poll(() => f.calls().some((call) => call.op === "build"), { timeout: 10_000 })
        .toBe(true);
      child.kill("SIGTERM");
      expect(await closed).toBe(143);
      expect(existsSync(f.lock)).toBe(false);
      expect(mutations(f.calls())).toEqual([]);
    } finally {
      if (child.exitCode === null) child.kill("SIGTERM");
    }
  }, 15_000);
  it("releases only its own lock on interruption and does not stop active catch-up", async () => {
    const f = fixture({ SCENARIO: "catchup_timeout", NAVFLEET_HISTORY_WAIT_SECONDS: "20" });
    const child = spawn("bash", f.argv(["--start-only", "--down"]), { env: f.environment });
    let output = "";
    child.stdout.on("data", (data: Buffer) => {
      output += data.toString();
      if (output.includes("[开始] 历史等待")) child.kill("SIGINT");
    });
    const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
    expect(status).toBe(130);
    expect(existsSync(f.lock)).toBe(false);
    expect(f.calls().filter((call) => ["up", "down"].includes(call.op))).toEqual([]);
    expect(
      f
        .calls()
        .filter((call) => call.op === "stop")
        .every((call) => call.args.at(-1) === "backend"),
    ).toBe(true);
  }, 10_000);
});
