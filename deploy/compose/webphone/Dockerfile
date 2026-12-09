# ZenConnect dev web phone: static page + JsSIP, served over HTTPS on 8080 with the edge's dev certificate.
FROM node:22-alpine AS deps
WORKDIR /w
# The JsSIP npm package ships CommonJS only; bundle it into one browser file (global JsSIP).
RUN npm install --no-audit --no-fund jssip@3.10.1 esbuild@0.25.4 \
 && npx esbuild node_modules/jssip/lib-es5/JsSIP.js --bundle --minify --format=iife \
      --global-name=JsSIP --platform=browser --outfile=jssip.min.js \
 && test -s jssip.min.js

FROM nginx:1.28-alpine
COPY --from=deps /w/jssip.min.js /usr/share/nginx/html/vendor/jssip.min.js
COPY --from=deps /w/node_modules/jssip/LICENSE /usr/share/nginx/html/vendor/JSSIP-LICENSE
COPY site/ /usr/share/nginx/html/
# a template: the nginx image fills in ${SIP_IP} at start (host network: listen on the host address only)
COPY nginx.conf /etc/nginx/templates/default.conf.template
