"""Real loopback HTTP smoke (Linux/macOS); never uses the configured live service.

Prepare with python_runtime.py, then:
python tests/smoke_python_runtime.py --data-dir /path/to/test/data --expected-python 3.15
External template paths can be supplied with repeated --extra-template-dir flags.
"""
import argparse
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import urllib.request
import uuid


def request(url, fields=None, images=None):
    if fields is None:
        with urllib.request.urlopen(url, timeout=30) as r:return r.status,r.read()
    boundary='meme-'+uuid.uuid4().hex
    body=bytearray()
    for name,value in fields:
        body.extend(('--'+boundary+'\r\nContent-Disposition: form-data; name="'+name+'"\r\n\r\n'+value+'\r\n').encode())
    for image in images or []:
        body.extend(('--'+boundary+'\r\nContent-Disposition: form-data; name="images"; filename="test.png"\r\nContent-Type: image/png\r\n\r\n').encode())
        body.extend(image);body.extend(b'\r\n')
    body.extend(('--'+boundary+'--\r\n').encode())
    req=urllib.request.Request(url,data=bytes(body),headers={'Content-Type':'multipart/form-data; boundary='+boundary})
    with urllib.request.urlopen(req,timeout=45) as r:return r.status,r.read()


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--data-dir',type=Path,required=True)
    parser.add_argument('--expected-python',required=True)
    parser.add_argument('--expected-count',type=int,default=295)
    parser.add_argument('--extra-template-dir',action='append',default=[])
    parser.add_argument('--extra-sample',action='append',default=[])
    parser.add_argument('--asset-dir',type=Path,help='Optional official petpet PNGs 0.png..4.png')
    args=parser.parse_args()
    if os.name=='nt':parser.error('This HTTP smoke isolates config with XDG; use --probe on Windows instead')
    py=args.data_dir/'venv/bin/python';meme=args.data_dir/'venv/bin/meme'
    state=json.loads((args.data_dir/'python-runtime/environment.json').read_text())
    assert state['python'].startswith(args.expected_python+'.'),state
    subprocess.run([str(py),'-m','pip','check'],check=True,stdout=subprocess.PIPE)
    if args.asset_dir:
        # Write only inside the explicitly supplied test environment.
        code='from pathlib import Path;import importlib.metadata;print(importlib.metadata.distribution("meme-generator").locate_file("meme_generator/memes/petpet/images"))'
        target=Path(subprocess.check_output([str(py),'-c',code],text=True).strip())
        target.mkdir(exist_ok=True)
        for n in range(5):(target/(str(n)+'.png')).write_bytes((args.asset_dir/(str(n)+'.png')).read_bytes())
    with tempfile.TemporaryDirectory(prefix='http-smoke-',dir=args.data_dir) as temp:
        temp=Path(temp);env=os.environ.copy()
        for k,v in [('XDG_CONFIG_HOME','config'),('XDG_DATA_HOME','data'),('XDG_CACHE_HOME','cache')]:env[k]=str(temp/v)
        env.update(PYTHONUTF8='1',PYTHONIOENCODING='utf-8',PYTHONNOUSERSITE='1')
        env.pop('PYTHONPATH',None);env.pop('PYTHONHOME',None)
        config=temp/'config/meme_generator';config.mkdir(parents=True)
        with socket.socket() as s:s.bind(('127.0.0.1',0));port=s.getsockname()[1]
        (config/'config.toml').write_text('[meme]\nmeme_dirs = '+json.dumps(args.extra_template_dir)+'\n[server]\nhost = "127.0.0.1"\nport = '+str(port)+'\n',encoding='utf-8')
        input_path=temp/'input.png'
        code='from PIL import Image,ImageDraw;import sys;i=Image.new("RGB",(160,160),"#ee3355");d=ImageDraw.Draw(i);d.rectangle((20,30,110,130),fill="#3399dd");d.ellipse((60,5,150,95),fill="#ffee33");i.save(sys.argv[1])'
        subprocess.run([str(py),'-c',code,str(input_path)],check=True)
        image=input_path.read_bytes();report={'python':state['python'],'packages':state['packages'],'results':[]}
        logfile=temp/'server.log'
        with logfile.open('wb') as log:
            p=subprocess.Popen([str(meme),'run'],env=env,cwd=temp,stdout=log,stderr=subprocess.STDOUT)
            try:
                base='http://127.0.0.1:'+str(port)
                for _ in range(300):
                    if p.poll() is not None:raise RuntimeError('CLI exited: '+logfile.read_text(errors='replace')[-3000:])
                    try:status,body=request(base+'/memes/keys');break
                    except OSError:time.sleep(.1)
                else:raise TimeoutError('HTTP startup timeout')
                keys=json.loads(body);assert status==200 and len(keys)==args.expected_count,(status,len(keys))
                report['template_count']=len(keys)
                selected=['pixelate','douyin','cyan','symmetric','pornhub','google','turn','wave','rotate_3d','universal','5000choyen']
                if args.asset_dir:selected.append('petpet')
                selected.extend(args.extra_sample)
                for key in selected:
                    assert key in keys,key
                    status,body=request(base+'/memes/'+key+'/info');assert status==200
                    params=json.loads(body)['params_type']
                    texts=params['default_texts'] or ['Compatibility']*params['min_texts']
                    while len(texts)<params['min_texts']:texts.append('Compatibility')
                    status,body=request(base+'/memes/'+key+'/',[('texts',s) for s in texts], [image]*params['min_images'])
                    assert status==200,(key,status)
                    result_path=temp/(key+'.image');result_path.write_bytes(body)
                    code='from PIL import Image;import sys,json;i=Image.open(sys.argv[1]);print(json.dumps({"format":i.format,"frames":getattr(i,"n_frames",1),"size":i.size}));i.verify()'
                    info=json.loads(subprocess.check_output([str(py),'-c',code,str(result_path)],text=True))
                    if key=='douyin':assert info['frames']==10,info
                    if key=='petpet':assert info['frames']==5,info
                    report['results'].append({'key':key,'status':status,'bytes':len(body),**info})
                if 'Failed to import' in logfile.read_text(errors='replace'):raise AssertionError('Template import failed')
            except BaseException as exc:
                raise RuntimeError(str(exc)+'; server log: '+logfile.read_text(errors='replace')[-6000:]) from exc
            finally:
                p.terminate()
                try:p.wait(timeout=10)
                except subprocess.TimeoutExpired:p.kill();p.wait(timeout=5)
        print(json.dumps(report,ensure_ascii=False,indent=2))


if __name__=='__main__':main()
