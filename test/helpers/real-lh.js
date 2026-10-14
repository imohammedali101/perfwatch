// Import right after tmpdata.js to use the real Lighthouse worker instead of the scripted fake.
delete process.env.PERFWATCH_LH_CHILD;
