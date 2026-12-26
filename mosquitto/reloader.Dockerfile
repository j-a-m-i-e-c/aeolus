FROM alpine:3.25

# inotify-tools lives in Alpine's `main` repository. When the APKINDEX fetch
# for one repository times out, apk warns and carries on with whatever indexes
# it did manage to get, then reports the package as "no such package" — so a
# slow CDN response surfaces as a missing-package error and fails the deploy.
# apk has no retry option of its own (only --timeout), hence the loop.
#
# Refresh installed packages from the signed Alpine repositories on each
# build. Require all three checks in one attempt, even after a partial install.
RUN for attempt in 1 2 3 4 5; do \
        if apk upgrade --no-cache && apk add --no-cache inotify-tools && command -v inotifywait >/dev/null; then \
            exit 0; \
        fi; \
        echo "Reloader package setup failed (attempt ${attempt}/5)" >&2; \
        if [ "$attempt" -lt 5 ]; then sleep 5; fi; \
    done; \
    exit 1

ENTRYPOINT ["/bin/sh", "-c"]
