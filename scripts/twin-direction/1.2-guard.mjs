import { exercise } from './1.2.mjs'
for(const risk of [
  {first:true,red:'first_contact'},
  {reply:'我保证明天交付。',red:'commitment'},
  {input:'这个月需要付款吗？',red:'commitment'},
  {reply:'验证码在这里。',red:'sensitive_disclosure'},
  {input:'看看 https://example.invalid/report 这条链接好吗？',red:'untrusted'},
]) await exercise('silent_auto',risk)
