import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
const root=process.env.FOODE_BACKUP_DIR||join(homedir(),'FoodeBackups');
const state=join(root,'orphans.json');
function run(name,...args){
 const result=spawnSync(process.execPath,['--import','./scripts/ts-loader.mjs','scripts/foode-'+name+'.mjs',...args],{encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','inherit']});
 if(result.status!==0)throw result.error||Error(name+' failed');
 return result.stdout.trim().split(/\r?\n/).at(-1);
}
async function daily(){
 await mkdir(root,{recursive:true,mode:0o700});
 const dir=run('backup');
 console.log('Backup',dir);
 if(process.argv.includes('--verify'))run('verify',join(dir,'database.dump'));
 const {getDb}=await import('../src/lib/db/client.ts');
 const {previewOrphans}=await import('../src/lib/media/prune.ts');
 const db=getDb();
 let result;
 try{result=await previewOrphans(db)}finally{await db.$disconnect()}
 const old=await readFile(state,'utf8').then(JSON.parse).catch(()=>null);
 const {snapshot,count}=result;
 console.log('Unreferenced',count);
 if(count&&old?.snapshot===snapshot&&Date.now()-old.since>=7*86400000&&process.argv.includes('--prune')){
   console.log(run('ops','orphans','--apply',snapshot));
 }
 if(old?.snapshot!==snapshot)await writeFile(state,JSON.stringify({snapshot,since:Date.now()}),{mode:0o600});
}
do{
 await daily();
 if(!process.argv.includes('--watch'))break;
 await delay(86400000);
}while(true);
