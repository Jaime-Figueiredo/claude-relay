# Alternative to the bind-mount stack: bake the files into an image.
#   docker build -t claude-relay . && docker run -d -p 8787:8787 -e RELAY_TOKEN=... claude-relay
FROM node:20-alpine
WORKDIR /app
COPY server.js ./
COPY public ./public
RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 8787
CMD ["node", "server.js"]
