import os

# The engine reads this once, when it is first imported, so it is set before anything
# in `app` can import it. Left at the engine's own default (on), READ_CSV and the other
# READ_* functions would let anyone signed in read this container's files and fetch
# from its private network, including a cloud machine's credentials service.
os.environ.setdefault("ALLOW_LOCAL_READS", "0")
