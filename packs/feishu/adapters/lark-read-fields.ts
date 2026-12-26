import { z } from 'zod'
export const approvalCode=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u)
export const chatID=z.string().regex(/^oc_[A-Za-z0-9_-]{1,180}$/u)
export const profileName=z.string().min(1).max(128).refine(s=>s===s.trim() && !/[\p{Cc}\p{Cs}]/u.test(s))
export const pageToken=z.string().min(1).max(2048).refine(s=>!/[\p{Cc}\p{Cs}]/u.test(s))
export const chatPageSize=z.number().int().min(1).max(50)
const params=z.object({container_id_type:z.literal('chat'),container_id:chatID,sort_type:z.literal('ByCreateTimeDesc'),
  page_size:chatPageSize,page_token:pageToken.optional()}).strict()
export function exactHistoryParams(raw:string) {
  try{
    const value:unknown=JSON.parse(raw)
    return params.safeParse(value).success && JSON.stringify(value)===raw
  }catch{return false}
}
const memberParams=z.object({page_size:z.number().int().min(1).max(100),page_token:pageToken.optional()}).strict()
export function chatMembersParams(raw:string) {
  try{
    const value:unknown=JSON.parse(raw)
    return memberParams.safeParse(value).success && JSON.stringify(value)===raw
  }catch{return false}
}
