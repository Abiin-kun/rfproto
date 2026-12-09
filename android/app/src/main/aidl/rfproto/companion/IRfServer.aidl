package rfproto.companion;

// The privileged server as a Shizuku user service. start() hands it one end of
// a socket pair; everything else goes over that socket (see server/Ipc.java).
interface IRfServer {
    // Shizuku calls this transaction when the service is unbound with remove=true.
    void destroy() = 16777114;

    void start(in ParcelFileDescriptor socket) = 1;
}
