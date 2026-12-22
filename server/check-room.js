require('dotenv').config();
const { RoomServiceClient } = require('livekit-server-sdk');
(async () => {
  const url = process.env.LIVEKIT_API_URL;
  const key = process.env.LIVEKIT_API_KEY;
  const secret = process.env.LIVEKIT_API_SECRET;
  const room = process.argv[2];
  const client = new RoomServiceClient(url, key, secret);
  try {
    const parts = await client.listParticipants(room);
    console.log('participants:', parts.map(p => ({ identity: p.identity, name: p.name, tracks: p.tracks?.length })));
  } catch (e) {
    console.error('ERR', e.message);
  }
  process.exit(0);
})().catch(e=>{console.error(e);process.exit(1);});
