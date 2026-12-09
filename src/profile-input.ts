import {z} from "zod";
export const noUserArgs=z.object({}).strict();
export const appendInput=z.object({
 note_id:z.string().regex(/^[1-9][0-9]*$/).refine(x=>BigInt(x)<=9223372036854775807n),
 content:z.string().refine(x=>x.trim().length>0&&!x.includes("\0")&&Buffer.byteLength(x,"utf8")<=1048576),
 expected_version:z.number().int().safe().nonnegative(),
 client_request_id:z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/)
}).strict();
export const tagsInput=z.object({query:z.string().refine(x=>Array.from(x).length<=64).optional(),page:z.number().int().min(1).max(100000).nullish(),page_size:z.number().int().min(1).max(100).nullish()}).strict();
