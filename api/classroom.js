import {createCipheriv, createDecipheriv, createHash, randomBytes} from 'node:crypto';
import pg from 'pg';
import QRCode from 'qrcode';
import {PDFDocument, PageSizes} from 'pdf-lib';

const site = 'https://vacationplanner-xi.vercel.app';
const redirect_uri = site + '/api/classroom';
const drive = 'https://www.googleapis.com/drive/v3';
const scope = 'https://www.googleapis.com/auth/drive.file';
const {GOOGLE_CLIENT_ID: client_id, GOOGLE_CLIENT_SECRET: client_secret, DATABASE_URL} = process.env;
const db = new pg.Pool({connectionString:DATABASE_URL, max:4, connectionTimeoutMillis:10000});
db.on('error', () => console.error('Idle database connection closed'));
const random = () => randomBytes(24).toString('base64url');
const digest = value => createHash('sha256').update(value).digest();
let ready;

async function initialize(){
  await db.query(`
    SELECT pg_advisory_xact_lock(512448);
    CREATE TABLE IF NOT EXISTS teachers(
      owner text PRIMARY KEY, credential text NOT NULL
    );
    CREATE TABLE IF NOT EXISTS classrooms(
      code text PRIMARY KEY, owner text NOT NULL REFERENCES teachers ON DELETE CASCADE,
      folder text UNIQUE NOT NULL, settings jsonb NOT NULL,
      closed boolean DEFAULT false, created timestamptz DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS teacher_classes ON classrooms(owner,created DESC);
    CREATE TABLE IF NOT EXISTS receipts(
      code text REFERENCES classrooms ON DELETE CASCADE, fingerprint text,
      fileid text NOT NULL, sent boolean DEFAULT false, created timestamptz DEFAULT now(),
      PRIMARY KEY(code,fingerprint)
    );`);
}
function requireThat(ok,status=400,message='입력 정보를 확인해 주세요.'){
  if(!ok) throw Object.assign(new Error(message),{status});
}
function seal(value,purpose){
  const iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',digest(client_secret+purpose),iv);
  return Buffer.concat([iv,cipher.update(value,'utf8'),cipher.final(),cipher.getAuthTag()]).toString('base64url');
}
function open(value,purpose){
  const data=Buffer.from(value,'base64url');
  const cipher=createDecipheriv('aes-256-gcm',digest(client_secret+purpose),data.subarray(0,12));
  cipher.setAuthTag(data.subarray(-16));
  return Buffer.concat([cipher.update(data.subarray(12,-16)),cipher.final()]).toString();
}
function cookie(name,value,seconds){
  return `__Host-${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${seconds}`;
}
function currentTeacher(req){
  try{
    const {owner,expires}=JSON.parse(open(req.cookies['__Host-teacher'],'session'));
    if(expires>Date.now()) return owner;
  }catch{}
  return null;
}
async function google(url,options={}){
  const response=await fetch(url,{...options,signal:AbortSignal.timeout(20000)});
  if(!response.ok){
    console.error('Google request failed',new URL(url).pathname,response.status);
    requireThat(false,502,'Google 드라이브에 연결하지 못했어요. 선생님이 다시 로그인하고 폴더를 확인해 주세요.');
  }
  return response.json();
}
function token(params){
  return google('https://oauth2.googleapis.com/token',{
    method:'POST',body:new URLSearchParams({client_id,client_secret,...params})
  });
}
async function authorization(teacher){
  const refresh_token=open(teacher.credential,'drive:'+teacher.owner);
  const result=await token({grant_type:'refresh_token',refresh_token});
  return {Authorization:'Bearer '+result.access_token};
}
async function callback(req,res){
  const state=req.cookies['__Host-state'];
  requireThat(state && state===req.query.state && typeof req.query.code==='string',403);
  const tokens=await token({code:req.query.code,redirect_uri,grant_type:'authorization_code'});
  requireThat(tokens.refresh_token && tokens.scope?.split(' ').includes(scope),403);
  const {user}=await google(drive+'/about?fields=user(permissionId)',{
    headers:{Authorization:'Bearer '+tokens.access_token}
  });
  requireThat(user?.permissionId,403);
  const owner=digest(user.permissionId).toString('hex');
  await db.query(`INSERT INTO teachers(owner,credential) VALUES($1,$2)
    ON CONFLICT(owner) DO UPDATE SET credential=excluded.credential`,
    [owner,seal(tokens.refresh_token,'drive:'+owner)]);
  const session=seal(JSON.stringify({owner,expires:Date.now()+8*3600000}),'session');
  res.setHeader('Set-Cookie',[cookie('state','',0),cookie('teacher',session,28800)]);
  return res.redirect(303,'/teacher.html');
}
function classSettings({school,grade,group,start,end,summer}){
  requireThat(typeof school==='string' && /^[\p{L}\d .·()-]{1,45}$/u.test(school) && school.trim());
  requireThat(/^[1-9]$/.test(grade) && /^[1-9]\d?$/.test(group) && typeof summer==='boolean');
  for(const date of [start,end]){
    requireThat(/^20\d\d-\d\d-\d\d$/.test(date) && Number.isFinite(Date.parse(date)) &&
      new Date(date).toISOString().startsWith(date));
  }
  requireThat(end>start && Date.parse(end)-Date.parse(start)<=84*86400000,400,'방학 기간을 1일부터 12주까지 설정해 주세요.');
  return {school:school.trim(),grade:String(grade),group:String(group),start,end,summer};
}
async function createRoom(owner,body){
  const settings=classSettings(body);
  const {school,grade,group,start,summer}=settings;
  const {rows:[teacher]}=await db.query('SELECT * FROM teachers WHERE owner=$1',[owner]);
  requireThat(teacher,401);
  const name=`${start.slice(0,4)} ${summer?'여름':'겨울'}방학 계획표 · ${school} ${grade}학년 ${group}반`;
  const code=random();
  const folder=await google(drive+'/files',{
    method:'POST',headers:{...await authorization(teacher),'Content-Type':'application/json'},
    body:JSON.stringify({name,mimeType:'application/vnd.google-apps.folder'})
  });
  await db.query('INSERT INTO classrooms(code,owner,folder,settings) VALUES($1,$2,$3,$4)',
    [code,owner,folder.id,settings]);
  return {code};
}
async function makePdf(pages){
  requireThat(Array.isArray(pages) && pages.length===3);
  const pdf=await PDFDocument.create();
  const [width,height]=PageSizes.A4;
  for(const data of pages){
    requireThat(typeof data==='string' && data.length<1600000 && data.startsWith('/9j/'));
    const bytes=Uint8Array.from(Buffer.from(data,'base64'));
    const image=await pdf.embedJpg(bytes).catch(()=>null);
    requireThat(image?.width===1588 && image.height===2246);
    pdf.addPage().drawImage(image,{width,height});
  }
  return Buffer.from(await pdf.save());
}
async function submit({code,number,name,pages}){
  requireThat(typeof number==='string' && /^[1-9]\d{0,2}$/.test(number));
  requireThat(typeof name==='string' && /^[\p{L}\p{M} .·'-]{1,32}$/u.test(name) && name.trim());
  const {rows:[room]}=await db.query(`SELECT owner,credential,folder FROM classrooms
    JOIN teachers USING(owner) WHERE code=$1 AND NOT closed`,[code]);
  requireThat(room,403,'제출이 마감됐거나 유효하지 않은 QR이에요.');
  const fingerprint=digest(code+JSON.stringify([name,number,pages])).toString('hex');
  const pdf=await makePdf(pages);
  const headers=await authorization(room);
  // A pre-generated Drive ID keeps concurrent retries from creating duplicate PDFs.
  const {ids}=await google(drive+'/files/generateIds?count=1',{headers});
  const client=await db.connect();
  let receipt;
  try{
    await client.query('BEGIN');
    const locked=await client.query('SELECT code FROM classrooms WHERE code=$1 AND NOT closed FOR UPDATE',[code]);
    requireThat(locked.rowCount,403,'제출이 마감됐어요.');
    const existing=await client.query('SELECT * FROM receipts WHERE code=$1 AND fingerprint=$2',[code,fingerprint]);
    receipt=existing.rows[0];
    if(!receipt){
      const count=await client.query('SELECT count(*) FROM receipts WHERE code=$1',[code]);
      requireThat(Number(count.rows[0].count)<200,429,'제출함이 가득 찼어요. 선생님께 알려 주세요.');
      receipt={fileid:ids[0]};
      await client.query('INSERT INTO receipts(code,fingerprint,fileid) VALUES($1,$2,$3)',[code,fingerprint,receipt.fileid]);
    }
    await client.query('COMMIT');
  }catch(error){
    await client.query('ROLLBACK');
    throw error;
  }finally{client.release();}
  if(receipt.sent) return {ok:true};
  const metadata={id:receipt.fileid,parents:[room.folder],mimeType:'application/pdf',
    name:number.padStart(2,'0')+'번 '+name.trim()+'.pdf'};
  const boundary=random();
  const body=Buffer.concat([
    Buffer.from('--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'+
      JSON.stringify(metadata)+'\r\n--'+boundary+'\r\nContent-Type: application/pdf\r\n\r\n'),
    pdf,Buffer.from('\r\n--'+boundary+'--')
  ]);
  const upload=await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart',{
    method:'POST',headers:{...headers,'Content-Type':'multipart/related; boundary='+boundary},body,
    signal:AbortSignal.timeout(25000)
  });
  if(upload.status===409){
    const file=await google(drive+'/files/'+receipt.fileid+'?fields=parents,trashed',{headers});
    requireThat(!file.trashed && file.parents?.includes(room.folder),502);
  }else requireThat(upload.ok,502,'저장하지 못했어요. 선생님께 드라이브 상태를 확인해 달라고 해 주세요.');
  await db.query('UPDATE receipts SET sent=true WHERE code=$1 AND fingerprint=$2',[code,fingerprint]);
  return {ok:true};
}

export default async function handler(req,res){
  res.setHeader('Cache-Control','private, no-store');
  res.setHeader('Referrer-Policy','no-referrer');
  const action=req.query.action;
  try{
    requireThat(client_secret && client_id && DATABASE_URL,503,'연결 설정 중이에요.');
    if(req.method==='GET' && action==='login'){
      const state=random();
      res.setHeader('Set-Cookie',cookie('state',state,600));
      const params=new URLSearchParams({client_id,state,redirect_uri,scope,
        response_type:'code',access_type:'offline',prompt:'consent select_account'});
      return res.redirect(302,'https://accounts.google.com/o/oauth2/v2/auth?'+params);
    }
    if(req.method==='POST'){
      requireThat(req.headers.origin===site && req.headers['content-type']?.startsWith('application/json'),403);
    }else requireThat(req.method==='GET' && !action,405);
    ready ??= initialize().catch(error=>{ready=null;throw error;});
    await ready;
    if(req.method==='GET') return await callback(req,res);
    const body=req.body || {};
    const {code}=body;
    if(['join','submit','toggle','qr'].includes(action)){
      requireThat(typeof code==='string' && /^[\w-]{32}$/.test(code));
    }
    if(action==='join'){
      const {rows:[room]}=await db.query('SELECT settings,closed FROM classrooms WHERE code=$1',[code]);
      requireThat(room,404,'유효하지 않은 학급 QR이에요.');
      return res.json(room);
    }
    if(action==='submit') return res.json(await submit(body));
    const owner=currentTeacher(req);
    if(action==='list'){
      if(!owner) return res.json({login:false});
      const result=await db.query(`SELECT code,settings,folder,closed,
        (SELECT count(*) FROM receipts r WHERE r.code=c.code AND sent) AS total
        FROM classrooms c WHERE owner=$1 ORDER BY created DESC`,[owner]);
      return res.json({login:true,rooms:result.rows});
    }
    requireThat(owner,401,'다시 로그인해 주세요.');
    if(action==='create') return res.json(await createRoom(owner,body));
    if(action==='toggle'){
      requireThat(typeof body.closed==='boolean');
      const updated=await db.query('UPDATE classrooms SET closed=$1 WHERE code=$2 AND owner=$3',[body.closed,code,owner]);
      requireThat(updated.rowCount,404);
    }else if(action==='qr'){
      const room=await db.query('SELECT code FROM classrooms WHERE code=$1 AND owner=$2',[code,owner]);
      requireThat(room.rowCount,404);
      const url=site+'/#class='+code;
      return res.json({url,qr:await QRCode.toDataURL(url,{width:600,margin:4})});
    }else if(action==='logout' || action==='disconnect'){
      if(action==='disconnect') await db.query('DELETE FROM teachers WHERE owner=$1',[owner]);
      res.setHeader('Set-Cookie',cookie('teacher','',0));
    }else requireThat(false,404);
    return res.json({ok:true});
  }catch(error){
    if(!error.status) console.error('Classroom operation failed',error.code||error.name);
    if(req.method==='GET' && !action) return res.redirect(303,'/teacher.html?error=login');
    return res.status(error.status||500).json({error:error.status?error.message:'연결에 실패했어요. 잠시 후 다시 시도해 주세요.'});
  }
}

