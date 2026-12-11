# The dashboard on an always-on container host (for Vercel, see api/index.js and vercel.json).
#
# Only the code goes into the image: accounts.json, passwords.json, data/ and exports/ never do.
# On the server, set these (README: "Running it on the internet", Other hosts):
#   TT_ACCOUNTS_JSON   the whole text of accounts.json (a secret: it holds the API keys)
#   TT_PASSWORDS_JSON  the whole text of passwords.json (made with start-dashboard.bat, option 3)
# and attach a disk at /data, where notifications, sign-ins and today's P&L curve are kept.
FROM node:24-alpine

WORKDIR /app
# Set TZ on the server to your time zone (for example America/New_York or Asia/Kolkata): it decides
# where "today" starts for the P&L curve and the times shown. Without it the server uses UTC.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    TT_DATA_DIR=/data

COPY package.json server.js ./
COPY src ./src
COPY public ./public

# Runs as root: many hosts attach the /data disk owned by root.
RUN mkdir -p /data
EXPOSE 8080
CMD ["node", "server.js"]
