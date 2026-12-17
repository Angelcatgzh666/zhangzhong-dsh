FROM python:3.12-alpine
WORKDIR /opt/dsh-relay
COPY relay.py /opt/dsh-relay/relay.py
RUN mkdir -p /var/lib/dsh-relay && adduser -D -H -u 10001 relay && chown -R relay:relay /var/lib/dsh-relay
USER relay
EXPOSE 8100
ENTRYPOINT ["python3", "/opt/dsh-relay/relay.py"]