#!/data/data/com.termux/files/usr/bin/bash
# הפעלת "שירים בוט" ב-Termux — פקודה אחת: ~/music-bot.sh
termux-wake-lock 2>/dev/null
cd ~/music-bot || exit 1
# עצור מופע קודם של שרת השירים בלבד (לא נוגע בבוט הוואטסאפ)
for pid in $(pgrep -f "node server.js" 2>/dev/null); do kill "$pid" 2>/dev/null; done
sleep 1
setsid nohup node server.js > bot.log 2>&1 < /dev/null &
sleep 2
tail -n 5 bot.log
echo "שירים בוט רץ. באפליקציה: פאנל שירים בוט."
