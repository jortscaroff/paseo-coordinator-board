// Embedded in the worker's standalone runner. These are declared suite totals, never a pass verdict.
export const gradleEvidence = String.raw`
import * as reportFs from "node:fs";
import * as reportPath from "node:path";

function collectGradleEvidence(cwd, startedAtMs) {
  const fs=reportFs, {join,relative}=reportPath, reports=[];
  const counts={tests:0,failures:0,errors:0,skipped:0};
  let entries=50000, bytes=16*1024*1024, paths=128*1024;
  let stale=0, malformed=0, limited=false;

  function read(file) {
    const stat=fs.lstatSync(file);
    if (!stat.isFile()) return;
    if (!(stat.mtimeMs>startedAtMs && stat.mtimeMs<Date.now()+1)) { stale++; return; }
    const path=relative(cwd,file);
    paths-=Buffer.byteLength(JSON.stringify(path));
    bytes-=stat.size;
    if (stat.size>1024*1024 || bytes<0 || paths<0 || reports.length>=1024) { limited=true; return; }
    const fd=fs.openSync(file,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW??0) | (fs.constants.O_NONBLOCK??0));
    const data=Buffer.alloc(stat.size+1);
    try {
      const now=fs.fstatSync(fd);
      if (!now.isFile() || now.dev!==stat.dev || now.ino!==stat.ino || now.mtimeMs!==stat.mtimeMs ||
          fs.readSync(fd,data,0,data.length,0)!==stat.size) { malformed++; return; }
    } finally { fs.closeSync(fd); }
    const text=data.toString("utf8",0,stat.size).trim();
    const header=/^(?:<\?xml[^?]*\?>\s*)?<testsuite\s([^<>]*)>/.exec(text.slice(0,8192));
    const closing="</testsuite>";
    if (!header || !text.endsWith(closing) || /<\/?testsuite\b/.test(text.slice(header[0].length,-closing.length))) {
      malformed++; return;
    }
    const fields=Object.keys(counts), attrs=new Map(), source=header[1].trim();
    const attr=/([\w:.-]+)=(?:"([^"]*)"|'([^']*)')(?:\s+|$)/y;
    while (attr.lastIndex<source.length) {
      const m=attr.exec(source);
      if (!m || attrs.has(m[1])) { malformed++; return; }
      attrs.set(m[1],m[2]??m[3]);
    }
    if (!fields.every(key=>/^\d{1,9}$/.test(attrs.get(key)))) { malformed++; return; }
    const [tests,failures,errors,skipped]=fields.map(key=>Number(attrs.get(key)));
    if (failures+errors+skipped>tests) { malformed++; return; }
    for (const key of fields) counts[key]+=Number(attrs.get(key));
    reports.push(path);
  }

  function walk(dir,depth,results=false) {
    if (depth>24) { limited=true; return; }
    const handle=fs.opendirSync(dir);
    try {
      for (let item; !limited && (item=handle.readSync());) {
        if (--entries<0) { limited=true; break; }
        const file=join(dir,item.name);
        if (item.isDirectory()) {
          if (!results && item.name==="build") {
            const child=join(file,"test-results");
            if (fs.lstatSync(child,{throwIfNoEntry:false})?.isDirectory()) walk(child,depth+1,true);
          } else if (!item.name.startsWith(".") && item.name!=="node_modules") walk(file,depth+1,results);
        } else if (results && item.isFile() && /^TEST-.+\.xml$/.test(item.name)) read(file);
      }
    } finally { handle.closeSync(); }
  }
  try {
    if (fs.lstatSync(cwd).isDirectory()) walk(cwd,0);
    else limited=true;
  } catch { limited=true; }
  reports.sort();
  const status=limited?"limited":malformed?"malformed":reports.length?"collected":stale?"stale":"missing";
  return {status,reports,counts,stale,malformed,limited};
}
`;
