FROM python:3.13-slim

WORKDIR /app
COPY apps/x-collector /app/apps/x-collector
COPY ops/deploy/production-runtime/x-launch-guard.py /usr/local/lib/social-monitor/x-launch-guard.py
# Keep the SDK dependency used by the retained Linux qualification; Scweet only sets a lower bound.
RUN pip install --no-cache-dir "SQLAlchemy==2.1.9" /app/apps/x-collector

ARG SOCIAL_MONITOR_CI_RUN_ID
ARG SOCIAL_MONITOR_CI_RUN_ATTEMPT
ARG SOCIAL_MONITOR_RELEASE_SHA
LABEL org.opencontainers.image.revision="${SOCIAL_MONITOR_RELEASE_SHA}" \
      social-monitor.ci-run-id="${SOCIAL_MONITOR_CI_RUN_ID}" \
      social-monitor.ci-run-attempt="${SOCIAL_MONITOR_CI_RUN_ATTEMPT}" \
      social-monitor.component="x-collector" \
      social-monitor.x-sdk="Scweet=5.8.3;SQLAlchemy=2.1.9;curl_cffi=0.17.0"

WORKDIR /app/apps/x-collector
USER 1000:1000
ENTRYPOINT ["python", "/usr/local/lib/social-monitor/x-launch-guard.py", "container-exec"]
CMD ["python", "-m", "x_collector"]
