import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root=fileURLToPath(new URL(".",import.meta.url));
function run(script,args=[],input,env=process.env) {
  const result=spawnSync(process.execPath,[script,...args],{encoding:"utf8",input:input ? JSON.stringify(input) : undefined,env,timeout:45000,maxBuffer:1024*1024});
  let value;
  try {value=JSON.parse(result.stdout||"");} catch {throw Error("企业微信准备未完成，请检查客户端登录状态和系统权限");}
  if (value.error) {
    const messages={LOCAL_PROFILE_ENOENT:"请先登录企业微信后再启用",LOCAL_PROFILE_EPERM:"macOS 阻止读取企业微信本地数据，请检查隐私权限",LOCAL_PROFILE_EACCES:"macOS 阻止读取企业微信本地数据，请检查隐私权限",NATIVE_BINARY_CHANGED:"当前企业微信版本尚不支持自动获取数据库密钥",VID_CLIENT_VERSION_CHANGED:"当前企业微信版本尚不支持自动获取数据库密钥",SERVER_REJECTED:"企业微信拒绝了密钥查询，请确认登录状态",TRANSPORT_FAILED_NO_RETRY:"密钥查询未完成，请检查网络后手动重试",TRANSPORT_TIMEOUT_NO_RETRY:"密钥查询未完成，请检查网络后手动重试"};
    throw Error(messages[value.error] || "企业微信准备失败："+String(value.error).slice(0,100));
  }
  if(result.error || result.status!==0) throw Error("企业微信准备未完成");
  return value;
}
export function readProfile(initializer=process.env.AICAT_PREPARE_INITIALIZER || path.join(root,"initialize.ts"),userHome) {
  const value=run(initializer,["--account"],undefined,userHome ? {...process.env,HOME:userHome} : process.env);
  if(typeof value.accountId!=="string" || !value.accountId || typeof value.dataDir!=="string" || !path.isAbsolute(value.dataDir)) throw Error("企业微信账号信息无效");
  return value;
}
if (import.meta.main) {
  try {
    const previous=await Bun.stdin.json();
    const profile=readProfile();
    const same=previous.accountId===profile.accountId && path.normalize(previous.dataDir||"")===path.normalize(profile.dataDir||"");
    let key;
    if(same && previous.key) {
      if(!run(path.join(root,"validate.ts"),[],{...profile,key:previous.key}).validated)
        throw Error("本地数据库验证失败，请检查账号、目录和密钥");
      key=previous.key;
    } else {
      const values=run(process.env.AICAT_PREPARE_INITIALIZER || path.join(root,"initialize.ts"));
      if(values.accountId!==profile.accountId || path.normalize(values.dataDir||"")!==path.normalize(profile.dataDir||""))
        throw Error("企业微信登录账号已变化，请重新启用");
      key=values.key;
    }
    if(typeof key!=="string" || !/^[A-Za-z0-9+/]{22}==$/.test(key)) throw Error("企业微信未返回有效数据库密钥");
    process.stdout.write(JSON.stringify({values:{accountId:profile.accountId,dataDir:path.normalize(profile.dataDir),key}})+"\n");
  } catch(error) {
    process.stdout.write(JSON.stringify({error:error instanceof Error ? error.message : "企业微信准备失败"})+"\n");
    process.exitCode=1;
  }
}
