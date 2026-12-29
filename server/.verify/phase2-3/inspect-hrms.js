const m=require('mysql2/promise');
(async()=>{
const c=await m.createConnection({host:'127.0.0.1',port:3306,user:'hrmsuser',password:'hrmspassword',database:'SellsHRMS'});
for (const t of ['tbl_employee','tbl_org_admin']) {
 const [cols]=await c.query('SHOW COLUMNS FROM `'+t+'`');
 console.log('=== '+t+' ===');
 console.log(cols.map(x=>x.Field).join(', '));
}
const [r]=await c.query('SELECT id,name,organisation_id FROM tbl_role WHERE organisation_id=26 OR organisation_id IS NULL ORDER BY id');
console.log('roles', JSON.stringify(r));
const [u]=await c.query('SELECT id,email,organisation_id,org_role_id,system_role,password_hash FROM tbl_user WHERE organisation_id=7 AND system_role="ORG_ADMIN" LIMIT 1');
console.log('admin hash sample', JSON.stringify(u));
await c.end();
})();