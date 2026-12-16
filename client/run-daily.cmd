@echo off
chcp 65001 >nul
"C:\nvm4w\nodejs\node.exe" "C:\Users\yummy\Desktop\srvprice-client-0.2.18\bin\srvprice-client.js" workflow daily >> "C:\Users\yummy\AppData\Local\srvprice-client\daily-cron.log" 2>&1
