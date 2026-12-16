import { send } from "./_util.js";
import { MARKETS } from "./_markets.js";
export default async function handler(_req: any, res: any) { send(res, 200, { program: "EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB", dex: "6ogqEo6qbCY5dmjkBQNXntoESE4HDHwKQGnushbPysFn", markets: MARKETS }); }
