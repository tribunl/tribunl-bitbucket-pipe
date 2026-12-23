# Tribunl Verdict pipe image (staging, not published).
# Small Node base, standard library only, no dependencies to install.
# The version is pinned rather than latest, per Atlassian pipe guidance.
FROM node:20-alpine

# Pipe script and core logic land at /pipe.sh and /tribunl.js.
COPY pipe /
COPY pipe.yml README.md LICENSE /

RUN chmod +x /pipe.sh

ENTRYPOINT ["/pipe.sh"]
