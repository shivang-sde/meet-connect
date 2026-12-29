const m=require('mysql2/promise');
const tables=process.argv.slice(2);
(async()=>{
const c=await m.createConnection({host:'127.0.0.1',port:3307,user:'root',password:'phase1',database:'connect_staging'});
for (const t of tables){
 const [cols]=await c.query('SHOW COLUMNS FROM `'+t+'`');
 console.log('=== '+t+' ===');
 console.log(cols.map(x=>x.Field).join(', '));
}
await c.end();
})();
