'use strict';
const search=document.getElementById('faq-search'),items=Array.from(document.querySelectorAll('#faq-items details')),status=document.getElementById('faq-result');
search.addEventListener('input',()=>{const q=search.value.trim().toLocaleLowerCase('ja-JP');let n=0;for(const item of items){item.hidden=!item.textContent.toLocaleLowerCase('ja-JP').includes(q);if(!item.hidden)n++;}status.textContent=q?n+'件の質問が見つかりました。':'';});
